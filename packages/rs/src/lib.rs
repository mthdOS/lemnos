//! Runs application actions, like publishing a package, safely when an agent, automation or API
//! asks for them. See <https://parade.method.computer>.

mod capability;
mod execute;
mod input;
mod outcome;
mod parade;
#[cfg(feature = "postgres")]
mod postgres;
mod rules;
mod store;
mod streams;
mod swarm;

pub use capability::{ActionError, Capability, CapabilityBuilder, Context, Request};
pub use outcome::{ConfigurationError, Evidence, Outcome, Status, Stopped};
pub use parade::{ApprovalRequest, Decision, Parade, ParadeBuilder};
pub use store::Store;
pub use streams::{Streams, ursula::Ursula};
pub use swarm::{
    Approved, Run, RunOutcome, RunRequest, Swarm, SwarmBuilder,
    agent::{Agent, Failure, StepOptions, Task, TryLater},
    worker::{Worker, WorkerOptions},
};

/// Any error of your own code. `?` turns every error type into it.
pub type Error = Box<dyn std::error::Error + Send + Sync>;

/// Compiles the examples of the documentation site's Rust page.
#[cfg(all(doctest, feature = "postgres"))]
#[doc = include_str!("../../../apps/docs/content/rust.mdx")]
struct DocsPage;
