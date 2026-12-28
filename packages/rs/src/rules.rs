//! Talks to the rules in `packages/blood`, which are compiled to WebAssembly.

use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use serde::{Serialize, de::DeserializeOwned};
use wasmtime::{
    Engine, Instance, Memory, Module, Result, Store, TypedFunc, ensure, error::Context as _,
};

static MODULE: LazyLock<Module> = LazyLock::new(|| {
    let bytes = include_bytes!(concat!(env!("OUT_DIR"), "/rules.bin"));
    // SAFETY: build.rs made these bytes with the same version of Wasmtime.
    unsafe { Module::deserialize(&Engine::default(), bytes) }.expect("the rules fit this machine")
});

/// What the rules decide about. The numbers are those of `parade_new`.
#[derive(Clone, Copy)]
pub(crate) enum Kind {
    Action = 0,
    Claims = 1,
    Input = 2,
    Worker = 3,
    Run = 4,
    Approval = 5,
    Ursula = 6,
    #[cfg(feature = "postgres")]
    Store = 7,
    #[cfg(feature = "postgres")]
    Stream = 8,
    #[cfg(feature = "postgres")]
    Followers = 9,
}

/// Copies of the rules that no machine is using. Starting one costs more than a whole action.
static IDLE: Mutex<Vec<Rules>> = Mutex::new(Vec::new());
const MOST_IDLE: usize = 64;
/// WebAssembly memory never shrinks, so a copy that had to grow beyond this is not kept.
const LARGE: usize = 4 << 20;

/// One state machine. Nothing else uses its copy of the rules, so a fault cannot reach another.
pub(crate) struct Machine {
    /// `None` once a call has failed, because the memory may be in any state then.
    rules: Option<Rules>,
    handle: u64,
}

impl Machine {
    pub(crate) fn new(kind: Kind) -> Result<Self> {
        let idle = lock(&IDLE).pop();
        let mut rules = idle.map_or_else(Rules::load, Ok)?;
        let handle = rules.new.call(&mut rules.store, kind as u32)?;
        ensure!(handle != 0, "Parade's rules are out of memory");
        Ok(Self { rules: Some(rules), handle })
    }

    pub(crate) fn step<Reply: DeserializeOwned>(
        &mut self,
        event: &impl Serialize,
    ) -> Result<Reply> {
        let mut rules = self.rules.take().context("Parade's rules failed earlier")?;
        let reply = rules.step(self.handle, &serde_json::to_vec(event)?)?;
        self.rules = Some(rules);
        Ok(serde_json::from_slice(&reply)?)
    }
}

impl Drop for Machine {
    fn drop(&mut self) {
        let Some(mut rules) = self.rules.take() else { return };
        let is_freed = rules.drop.call(&mut rules.store, self.handle).is_ok();
        let mut idle = lock(&IDLE);
        if is_freed && idle.len() < MOST_IDLE && rules.memory.data_size(&rules.store) <= LARGE {
            idle.push(rules);
        }
    }
}

/// One running copy of the rules, with a memory of its own.
struct Rules {
    store: Store<()>,
    memory: Memory,
    alloc: TypedFunc<(u32, u32), u32>,
    free: TypedFunc<(u32, u32), ()>,
    new: TypedFunc<u32, u64>,
    step: TypedFunc<(u64, u32, u32), u64>,
    take: TypedFunc<(u64, u32, u32), ()>,
    drop: TypedFunc<u64, ()>,
}

impl Rules {
    fn load() -> Result<Self> {
        let mut store = Store::new(MODULE.engine(), ());
        let instance = Instance::new(&mut store, &MODULE, &[])?;
        if let Ok(start) = instance.get_typed_func::<(), ()>(&mut store, "__wasm_call_ctors") {
            start.call(&mut store, ())?;
        }
        Ok(Self {
            memory: instance.get_memory(&mut store, "memory").context("no memory")?,
            alloc: instance.get_typed_func(&mut store, "blood_alloc")?,
            free: instance.get_typed_func(&mut store, "blood_free")?,
            new: instance.get_typed_func(&mut store, "parade_new")?,
            step: instance.get_typed_func(&mut store, "parade_step")?,
            take: instance.get_typed_func(&mut store, "parade_take")?,
            drop: instance.get_typed_func(&mut store, "parade_free")?,
            store,
        })
    }

    fn step(&mut self, machine: u64, event: &[u8]) -> Result<Vec<u8>> {
        let at = self.lend(event.len())?;
        self.memory.write(&mut self.store, at as usize, event)?;
        let size = self.step.call(&mut self.store, (machine, at, event.len() as u32))? as u32;
        self.free.call(&mut self.store, (at, event.len() as u32))?;
        ensure!(size > 0, "Parade's rules could not read an event");

        let mut reply = vec![0; size as usize];
        let at = self.lend(reply.len())?;
        self.take.call(&mut self.store, (machine, at, size))?;
        self.memory.read(&self.store, at as usize, &mut reply)?;
        self.free.call(&mut self.store, (at, size))?;
        Ok(reply)
    }

    fn lend(&mut self, size: usize) -> Result<u32> {
        let at = self.alloc.call(&mut self.store, (u32::try_from(size)?, 16))?;
        ensure!(at != 0, "Parade's rules are out of memory");
        Ok(at)
    }
}

/// Every lock in this crate guards state that a panic cannot leave half changed.
pub(crate) fn lock<State>(mutex: &Mutex<State>) -> MutexGuard<'_, State> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
