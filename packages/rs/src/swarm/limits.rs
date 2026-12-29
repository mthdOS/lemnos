//! The limits that all workers of a swarm share, and the places that a new task needs.

use std::{collections::HashSet, sync::Arc};

use serde_json::{Value, json};

use super::{agent::Agent, protocol::Limit};
use crate::{ConfigurationError, parade::refused};

/// In the order in which tasks take their places.
pub(super) type Limits = Arc<Vec<Limit>>;

pub(super) fn checked(limits: Vec<Limit>) -> Result<Limits, ConfigurationError> {
    let mut names = HashSet::new();
    for Limit { name, places } in &limits {
        let is_plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
        let starts_well = name.starts_with(|c: char| c.is_ascii_alphabetic());
        if !starts_well || name.len() > 100 || !name.chars().all(is_plain) {
            return Err(refused(format!(
                "The name of the limit \"{name}\" must be a letter, and then at most 99 letters, digits, - or _."
            )));
        }
        if *places == 0 {
            return Err(refused(format!("The limit \"{name}\" must be greater than 0.")));
        }
        if !names.insert(name) {
            return Err(refused(format!("The limit \"{name}\" was given twice.")));
        }
    }
    Ok(Arc::new(limits))
}

/// The places that a new task must have before it starts.
pub(super) fn places_for<Input, Output>(
    agent: &Agent<Input, Output>,
    input: &Input,
    limits: &Limits,
) -> Result<Vec<String>, ConfigurationError> {
    let mut places = agent.needs.as_ref().map(|needs| needs(input)).unwrap_or_default();
    let mut seen = HashSet::new();
    places.retain(|place| seen.insert(place.clone()));
    for place in &places {
        let name = place.split(':').next().unwrap_or_default();
        if !limits.iter().any(|limit| limit.name == name) {
            let agent = &agent.name;
            return Err(refused(format!(
                "Agent \"{agent}\" needs \"{place}\", but the swarm was given no limit \"{name}\"."
            )));
        }
    }
    Ok(places)
}

pub(super) fn declare(limits: &Limits) -> Value {
    json!({ "type": "declare", "limits": **limits })
}
