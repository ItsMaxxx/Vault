use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use std::{env, fs, process};

use anyhow::{Context, Result, bail};
use tokio::net::TcpListener;
use vault_server::accounts::{self, Accounts};
use vault_server::auth::{Auth, Origin};
use vault_server::{http, http::Access, store::Handle, vaults::Vaults};

const USAGE: &str = "vault-server --state <Ordner> --web <Ordner> [--port <n>] [--origin <Adresse>] [--vaults <Ordner>] (--notes <Ordner> [--container] | --demo)";

/// Whoever can put this file beside the database gets a new setup code. Windows hides the ending.
const RESET: [&str; 2] = ["anmeldung-zuruecksetzen", "anmeldung-zuruecksetzen.txt"];

macro_rules! demo {
    ($($name:literal),*) => { &[$(($name, include_bytes!(concat!("../../../web/demo/", $name)))),*] };
}
const DEMO: &[(&str, &[u8])] = demo![
    "Adenosin.md",
    "Bilder und Anhänge.md",
    "Eigenschaften und Bases.md",
    "Getränke.base",
    "Getränke/Cola.md",
    "Getränke/Espresso.md",
    "Getränke/Kamillentee.md",
    "Getränke/Matcha.md",
    "Koffein auf einen Blick.pdf",
    "Koffein im Blut.png",
    "Koffein und Schlaf.md",
    "Koffein.md",
    "Links und Lesen.md",
    "Schlafdruck.md",
    "Schreibhilfen.md",
    "Suche und Tags.md",
    "Vorlagen/Besprechung.md"
];

struct Args {
    state: PathBuf,
    web: PathBuf,
    port: u16,
    /// Without a folder: the example notes.
    notes: Option<PathBuf>,
    /// Where the folders of further vaults go. Otherwise into the one for `--state`.
    vaults: Option<PathBuf>,
    container: bool,
    /// With an address of its own, Vault asks everybody to sign in.
    origin: Option<Origin>,
}

fn parse(mut args: impl Iterator<Item = String>) -> Result<Args> {
    let (mut state, mut web, mut notes, mut vaults, mut origin) = (None, None, None, None, None);
    let (mut port, mut container, mut demo) = (8080, false, false);
    while let Some(arg) = args.next() {
        let mut value = || args.next().with_context(|| format!("Nach {arg} fehlt etwas."));
        match arg.as_str() {
            "--state" => state = Some(value()?.into()),
            "--web" => web = Some(value()?.into()),
            "--notes" => notes = Some(value()?.into()),
            "--vaults" => vaults = Some(value()?.into()),
            "--port" => port = value()?.parse().context("--port braucht eine Zahl bis 65535.")?,
            "--origin" => origin = Some(Origin::parse(&value()?)?),
            "--container" => container = true,
            "--demo" => demo = true,
            _ => bail!("Unbekannt: {arg}"),
        }
    }
    if demo == notes.is_some() || demo && (container || vaults.is_some()) {
        bail!("Entweder --notes <Ordner> oder --demo. --container und --vaults gehen nur mit --notes.")
    }
    Ok(Args { state: state.context("--state fehlt.")?, web: web.context("--web fehlt.")?, port, notes, vaults, container, origin })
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

fn write_example(file: &Path, text: &[u8]) -> Result<()> {
    fs::create_dir_all(file.parent().unwrap())?;
    Ok(fs::write(file, text)?)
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
            write_example(&notes.join(name), text)?;
        }
    }
    let store = Handle::open(&state.join("vault.db"))?;
    store.wait(move |s| s.open_as(demo))?;
    if demo {
        let names: Vec<_> = DEMO.iter().map(|d| d.0).collect();
        let all = names.clone();
        let new = store.wait(move |s| s.new_examples(&all))?;
        for (name, text) in DEMO.iter().filter(|(name, _)| new.contains(name)) {
            let file = notes.join(name);
            if !file.exists() {
                write_example(&file, text)?;
            }
        }
        store.wait(move |s| s.delivered_examples(&names))?;
    }
    // After the database of the first vault: the account may still lie in there.
    let accounts = Accounts::open(&state.join(accounts::FILE))?;
    if args.origin.is_some() {
        for file in RESET.map(|name| state.join(name)).iter().filter(|file| file.exists()) {
            // First the file: it must not take away the login again at every start.
            fs::remove_file(file).with_context(|| format!("Diese Datei lässt sich nicht löschen: {}", file.display()))?;
            accounts.wait(|a| a.reset_login())?;
            println!("Die Anmeldung wurde zurückgesetzt. Die Notizen sind unverändert.");
        }
    } else if demo && !accounts.wait(|a| a.needs_setup())? {
        // Without --origin the whole network may read and change them.
        bail!("Diese Beispielnotizen haben eine Anmeldung. Sie lassen sich nur mit --origin öffnen.")
    }
    let folders = args.vaults.unwrap_or_else(|| state.join("vaults"));
    if std::path::absolute(&folders)?.starts_with(std::path::absolute(&notes)?) {
        bail!("Der Ordner für --vaults darf nicht im Notizordner liegen: Die Notizen aller Vaults stünden dann auch im ersten.")
    }
    let script = fs::read_to_string(args.web.join("server/facts.js")).ok();
    let vaults = Vaults::new(accounts, &state, folders, demo, script);
    vaults.open_first(store, notes, if demo { "Beispielnotizen" } else { "Notizen" })?;
    vaults.open_others()?;

    let runtime = tokio::runtime::Runtime::new()?;
    let access = match args.origin {
        Some(origin) => Access::SignedIn(Arc::new(runtime.block_on(Auth::open(vaults.clone(), origin))?)),
        None if demo => Access::Network,
        None => Access::Computer,
    };
    // With an address of its own there is a program in front that adds HTTPS, on the same computer.
    let open = args.container || matches!(access, Access::Network);
    let address = if open { Ipv4Addr::UNSPECIFIED } else { Ipv4Addr::LOCALHOST };
    let listener = runtime.block_on(TcpListener::bind((address, args.port))).context("Der Port ist schon belegt. Läuft Vault schon?")?;
    println!("Vault: http://127.0.0.1:{}", listener.local_addr()?.port());
    if let Access::SignedIn(auth) = &access {
        if let Some(code) = &auth.setup_code {
            println!("Einrichtungscode: {code}");
        }
        println!("Anmeldung: {}", auth.origin.text);
    }

    runtime.block_on(async {
        tokio::select! {
            ended = http::serve(listener, vaults.clone(), &args.web, access) => ended,
            _ = stop_signal() => Ok(()),
        }
    })?;
    // Devices are cut off first, so that the last round of the folders sees everything they were told is saved.
    runtime.shutdown_timeout(Duration::from_secs(1));
    vaults.stop();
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
        fn names(dir: &str) -> Vec<String> {
            fs::read_dir(format!("../../web/demo/{dir}"))
                .unwrap()
                .flat_map(|e| {
                    let e = e.unwrap();
                    let name = dir.to_owned() + e.file_name().to_str().unwrap();
                    if e.file_type().unwrap().is_dir() { names(&(name + "/")) } else { vec![name] }
                })
                .collect()
        }
        let mut files = names("");
        files.sort();
        assert_eq!(files, DEMO.iter().map(|d| d.0).collect::<Vec<_>>());
    }

    #[test]
    fn example_notes_never_mix_with_a_real_folder() {
        let parse = |s: &str| parse(s.split(' ').map(String::from));
        for ok in [
            "--state s --web w --demo",
            "--state s --web w --notes n --port 0",
            "--state s --web w --notes n --container",
            "--state s --web w --notes n --vaults v",
            "--state s --web w --demo --origin http://localhost:1",
            "--state s --web w --notes n --container --origin https://a.example",
        ] {
            assert!(parse(ok).is_ok(), "{ok}");
        }
        for wrong in [
            "--state s --web w",
            "--state s --web w --demo --notes n",
            "--state s --web w --demo --container",
            "--state s --web w --demo --vaults v",
            "--state s --notes n",
            "--state s --web w --demo --port x",
            "--state s --web w --demo --prot 1",
            "--web w --demo --state",
            "--state s --web w --demo --origin http://a.example",
            "--state s --web w --demo --origin",
        ] {
            assert!(parse(wrong).is_err(), "{wrong}");
        }
    }
}
