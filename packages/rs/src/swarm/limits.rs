//! The limits that all workers of a swarm share, and the places that tasks and steps need.

use std::{collections::HashSet, sync::Arc};

use serde_json::{Value, json};

use super::{agent::Agent, protocol::Limit};
use crate::{ConfigurationError, parade::refused};

/// In the order in which their places are taken.
pub(super) type Limits = Arc<Vec<Limit>>;

pub(super) fn checked(limits: Vec<Limit>) -> Result<Limits, ConfigurationError> {
    let mut names = HashSet::new();
    for Limit { name, tasks, calls, per_second } in &limits {
        let is_plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
        let starts_well = name.starts_with(|c: char| c.is_ascii_alphabetic());
        if !starts_well || name.len() > 100 || !name.chars().all(is_plain) {
            return Err(refused(format!(
                "The name of the limit \"{name}\" must be a letter, and then at most 99 letters, digits, - or _."
            )));
        }
        let is_too_slow = per_second.is_some_and(|count| !(count > 0.0 && count.is_finite()));
        if tasks.or(*calls) == Some(0) || is_too_slow {
            return Err(refused(format!("The limit \"{name}\" must be greater than 0.")));
        }
        if tasks.is_none() && calls.is_none() && per_second.is_none() {
            let message = format!("The limit \"{name}\" must count calls at once or per second.");
            return Err(refused(message));
        }
        if !names.insert(name) {
            return Err(refused(format!("The limit \"{name}\" was given twice.")));
        }
    }
    Ok(Arc::new(limits))
}

/// A new size for one of a swarm's limits. What the limit is for cannot change.
pub(super) fn changed(limit: Limit, limits: &Limits) -> Result<Limits, ConfigurationError> {
    let name = &limit.name;
    let Some(own) = limits.iter().find(|own| own.name == *name) else {
        return Err(refused(format!("The swarm was given no limit \"{name}\" to change.")));
    };
    if own.tasks.is_some() != limit.tasks.is_some() {
        let used_for = if own.tasks.is_some() { "tasks" } else { "calls" };
        return Err(refused(format!("The limit \"{name}\" is for {used_for}, and must stay so.")));
    }
    checked(vec![limit])
}

/// The places that a new task must have before it starts.
pub(super) fn places_for<Input, Output>(
    agent: &Agent<Input, Output>,
    input: &Input,
    limits: &Limits,
) -> Result<Vec<String>, ConfigurationError> {
    let places = agent.needs.as_ref().map(|needs| needs(input)).unwrap_or_default();
    checked_places(&format!("Agent \"{}\"", agent.name), places, limits, Use::Task)
}

pub(super) enum Use {
    Task,
    Step,
}

/// Refuses places that nobody could ever get, or that are not meant for this.
pub(super) fn checked_places(
    who: &str,
    mut places: Vec<String>,
    limits: &Limits,
    by: Use,
) -> Result<Vec<String>, ConfigurationError> {
    let mut seen = HashSet::new();
    places.retain(|place| seen.insert(place.clone()));
    for place in &places {
        let name = place.split(':').next().unwrap_or_default();
        let Some(limit) = limits.iter().find(|limit| limit.name == name) else {
            return Err(refused(format!(
                "{who} needs \"{place}\", but the swarm was given no limit \"{name}\"."
            )));
        };
        // A step that waits keeps its worker busy, and a task with the place might need that
        // worker.
        let (is_for_it, actual, right) = match by {
            Use::Task => (limit.tasks.is_some(), "calls", "a step"),
            Use::Step => (limit.tasks.is_none(), "tasks", "an agent"),
        };
        if !is_for_it {
            return Err(refused(format!(
                "{who} needs \"{place}\", but the limit \"{name}\" is for {actual}. Only {right} can need it."
            )));
        }
    }
    Ok(places)
}

pub(super) fn declare(limits: &Limits) -> Value {
    json!({ "type": "declare", "limits": **limits })
}
