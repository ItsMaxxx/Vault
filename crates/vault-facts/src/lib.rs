//! Reads links, tags, aliases and properties of a note with the very code of the website: `web/src/server-facts.ts`, built into
//! `server/facts.js`. The script has no way to files, network or time; it only gets a text and gives one back.

use rquickjs::{Context, Error as Js, Function, Runtime};
use std::{
    cell::Cell,
    fmt,
    rc::Rc,
    time::{Duration, Instant},
};

/// What one note may take. An ordinary one of 1 MB, the most Vault allows, needs a second and 32 MB; one that consists of nothing but
/// tags in quotes or columns up to 25 seconds and all of this memory, measured with `tests/facts.rs`.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub memory: usize,
    pub time: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self { memory: 512 << 20, time: Duration::from_secs(60) }
    }
}

/// The thread needs more than this. Those that Rust starts have 2 MB, unless somebody asks for less.
const STACK: usize = 1 << 20;

/// The engine throws away what is left of a note at some point. After one with more bytes than this it does so at once.
const LARGE: usize = 50_000;

/// None of them says what is in the note.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    /// The script itself does not run, or has no function `facts`.
    Script,
    Time,
    Memory,
    /// The script gave up on this note.
    Note,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(match self {
            Error::Script => "the script for reading notes does not work",
            Error::Time => "reading the note took too long",
            Error::Memory => "reading the note took too much memory",
            Error::Note => "the note cannot be read",
        })
    }
}

impl std::error::Error for Error {}

pub struct Facts {
    script: String,
    limits: Limits,
    engine: Option<Engine>,
}

struct Engine {
    context: Context,
    /// The script is stopped after this.
    until: Rc<Cell<Instant>>,
}

impl Facts {
    pub fn new(script: impl Into<String>) -> Result<Self, Error> {
        Self::with_limits(script, Limits::default())
    }

    pub fn with_limits(script: impl Into<String>, limits: Limits) -> Result<Self, Error> {
        let script = script.into();
        let engine = Some(Engine::start(&script, limits)?);
        Ok(Self { script, limits, engine })
    }

    /// Links, tags, aliases and properties as JSON, exactly what the website finds. Parts of a text cut in the middle of an emoji
    /// are written as `\udXXX`, so whoever reads the JSON must not insist on valid strings where it does not need them.
    pub fn facts(&mut self, path: &str, text: &str) -> Result<String, Error> {
        let engine = match self.engine.take() {
            Some(engine) => engine,
            None => Engine::start(&self.script, self.limits)?,
        };
        let found = engine.run(path, text, self.limits)?;
        if text.len() > LARGE {
            engine.context.runtime().run_gc();
        }
        // After a failure nobody knows what state the engine is in, so the next note gets a new one.
        self.engine = Some(engine);
        Ok(found)
    }

    /// What the engine holds at this moment, in bytes.
    pub fn memory(&self) -> usize {
        self.engine.as_ref().map_or(0, |engine| engine.context.runtime().memory_usage().malloc_size as usize)
    }
}

impl Engine {
    fn start(script: &str, limits: Limits) -> Result<Self, Error> {
        let start = || -> rquickjs::Result<Self> {
            let runtime = Runtime::new()?;
            runtime.set_memory_limit(limits.memory);
            runtime.set_max_stack_size(STACK);
            let until = Rc::new(Cell::new(Instant::now() + limits.time));
            let end = until.clone();
            runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() > end.get())));
            let context = Context::full(&runtime)?;
            context.with(|ctx| {
                ctx.eval::<(), _>(script)?;
                ctx.globals().get::<_, Function>("facts").map(drop)
            })?;
            Ok(Self { context, until })
        };
        start().map_err(|_| Error::Script)
    }

    fn run(&self, path: &str, text: &str, limits: Limits) -> Result<String, Error> {
        self.until.set(Instant::now() + limits.time);
        self.context.with(|ctx| {
            let run = || ctx.globals().get::<_, Function>("facts")?.call((path, text));
            run().map_err(|error| {
                if Instant::now() > self.until.get() {
                    return Error::Time;
                }
                let thrown = ctx.catch();
                let message = thrown.as_exception().and_then(|e| e.message());
                match (error, message) {
                    (Js::Allocation, _) => Error::Memory,
                    // There was not even enough left for an error with a text.
                    (Js::Exception, None) if thrown.is_null() => Error::Memory,
                    (Js::Exception, Some(message)) if message == "out of memory" => Error::Memory,
                    _ => Error::Note,
                }
            })
        })
    }
}
