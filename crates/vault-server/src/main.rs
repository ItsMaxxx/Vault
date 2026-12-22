use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::Duration;
use std::{env, fs, process, thread};

use anyhow::{Context, Result, bail};
use tokio::net::TcpListener;
use vault_server::{folder::Folder, http, store::Handle};

const USAGE: &str = "vault-server --state <Ordner> --web <Ordner> [--port <n>] (--notes <Ordner> [--container] | --demo)";

macro_rules! demo {
    ($($name:literal),*) => { &[$(($name, include_str!(concat!("../../../web/demo/", $name)))),*] };
}
const DEMO: &[(&str, &str)] = demo!["Adenosin.md", "Koffein und Schlaf.md", "Koffein.md", "Schlafdruck.md"];

struct Args {
    state: PathBuf,
    web: PathBuf,
    port: u16,
    /// Without a folder: the example notes.
    notes: Option<PathBuf>,
    container: bool,
}

fn parse(mut args: impl Iterator<Item = String>) -> Result<Args> {
    let (mut state, mut web, mut notes, mut port, mut container, mut demo) = (None, None, None, 8080, false, false);
    while let Some(arg) = args.next() {
        let mut value = || args.next().with_context(|| format!("Nach {arg} fehlt etwas."));
        match arg.as_str() {
            "--state" => state = Some(value()?.into()),
            "--web" => web = Some(value()?.into()),
            "--notes" => notes = Some(value()?.into()),
            "--port" => port = value()?.parse().context("--port braucht eine Zahl bis 65535.")?,
            "--container" => container = true,
            "--demo" => demo = true,
            _ => bail!("Unbekannt: {arg}"),
        }
    }
    if demo == notes.is_some() || demo && container {
        bail!("Entweder --notes <Ordner> oder --demo. --container geht nur mit --notes.")
    }
    Ok(Args { state: state.context("--state fehlt.")?, web: web.context("--web fehlt.")?, port, notes, container })
}

fn main() {
    // The usual message could quote a note.
    std::panic::set_hook(Box::new(|panic| eprintln!("Interner Fehler in {}", panic.location().map_or("?".into(), |l| l.to_string()))));
    let args = parse(env::args().skip(1)).unwrap_or_else(|e| {
        eprintln!("{e}\n\n{USAGE}");
        process::exit(2)
    });
    if let Err(e) = run(args) {
        eprintln!("Vault konnte nicht starten: {e:#}");
        process::exit(1)
    }
}

fn run(args: Args) -> Result<()> {
    let demo = args.notes.is_none();
    // The whole network may read the example notes, so nothing of anybody else must ever lie there.
    let state = if demo { args.state.join("demo") } else { args.state };
    fs::create_dir_all(&state).context("Der Ordner für --state lässt sich nicht anlegen")?;
    let notes = args.notes.unwrap_or_else(|| state.join("notes"));
    if demo && !notes.exists() {
        fs::create_dir(&notes)?;
        for (name, text) in DEMO {
            fs::write(notes.join(name), text)?;
        }
    }
    let store = Handle::open(&state.join("vault.db"))?;
    store.wait(move |s| s.open_as(demo))?;
    let folder = Folder::open(notes, Box::new(store.clone())).context("Der Notizordner lässt sich nicht lesen")?;
    let (stop_folder, stopped) = mpsc::channel();

    let runtime = tokio::runtime::Runtime::new()?;
    let address = if demo || args.container { Ipv4Addr::UNSPECIFIED } else { Ipv4Addr::LOCALHOST };
    let listener = runtime.block_on(TcpListener::bind((address, args.port))).context("Der Port ist schon belegt. Läuft Vault schon?")?;
    println!("Vault: http://127.0.0.1:{}", listener.local_addr()?.port());

    let folder = thread::spawn(move || folder.run(stopped));
    runtime.block_on(async {
        tokio::select! {
            ended = http::serve(listener, store, &args.web, demo) => ended,
            _ = stop_signal() => Ok(()),
        }
    })?;
    // Devices are cut off first, so that the last round of the folder sees everything they were told is saved.
    runtime.shutdown_timeout(Duration::from_secs(1));
    drop(stop_folder);
    let _ = folder.join();
    Ok(())
}

#[cfg(unix)]
async fn stop_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let mut terminate = signal(SignalKind::terminate()).expect("SIGTERM");
    tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = terminate.recv() => {} }
}

#[cfg(windows)]
async fn stop_signal() {
    // When its window is closed, Windows gives the program a few seconds.
    let mut closed = tokio::signal::windows::ctrl_close().expect("closing the window");
    tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = closed.recv() => {} }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_example_notes_are_included() {
        let mut files: Vec<_> = fs::read_dir("../../web/demo").unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        files.sort();
        assert_eq!(files, DEMO.iter().map(|d| d.0).collect::<Vec<_>>());
    }

    #[test]
    fn example_notes_never_mix_with_a_real_folder() {
        let parse = |s: &str| parse(s.split(' ').map(String::from));
        for ok in ["--state s --web w --demo", "--state s --web w --notes n --port 0", "--state s --web w --notes n --container"] {
            assert!(parse(ok).is_ok(), "{ok}");
        }
        for wrong in [
            "--state s --web w",
            "--state s --web w --demo --notes n",
            "--state s --web w --demo --container",
            "--state s --notes n",
            "--state s --web w --demo --port x",
            "--state s --web w --demo --prot 1",
            "--web w --demo --state",
        ] {
            assert!(parse(wrong).is_err(), "{wrong}");
        }
    }
}
