//! Writes an input as the text that the rules compare, letter for letter as the TypeScript package
//! does, so that both recognize the same request.

use std::fmt::Write;

use serde_json::{Number, Value};

use crate::rules::{Kind, Machine};

/// JavaScript has no exact numbers beyond this and uses a `bigint`, written `12n`.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// The same as the rules compute when they claim a request.
pub(crate) fn fingerprint(name: &str, input: &Value) -> wasmtime::Result<String> {
    let sorted: String = Machine::new(Kind::Input)?.step(&spell(input))?;
    Ok(format!("{name}:{sorted}"))
}

pub(crate) fn spell(value: &Value) -> String {
    let mut text = String::new();
    write_value(value, &mut text);
    text
}

fn write_value(value: &Value, text: &mut String) {
    match value {
        Value::Number(number) => write_number(number, text),
        Value::Array(items) => write_list('[', ']', items, text, write_value),
        Value::Object(members) => write_list('{', '}', members, text, |(key, item), text| {
            let _ = write!(text, "{}:", Value::from(key.as_str()));
            write_value(item, text);
        }),
        plain => {
            let _ = write!(text, "{plain}");
        }
    }
}

fn write_list<Item>(
    open: char,
    close: char,
    items: impl IntoIterator<Item = Item>,
    text: &mut String,
    write_item: impl Fn(Item, &mut String),
) {
    text.push(open);
    for (index, item) in items.into_iter().enumerate() {
        if index > 0 {
            text.push(',');
        }
        write_item(item, text);
    }
    text.push(close);
}

fn write_number(number: &Number, text: &mut String) {
    let size = number.as_u64().or_else(|| number.as_i64().map(i64::unsigned_abs));
    let _ = match size {
        Some(size) if size > MAX_SAFE_INTEGER => write!(text, "{number}n"),
        Some(_) => write!(text, "{number}"),
        None => {
            let number = number.as_f64().unwrap_or_default();
            text.push_str(ryu_js::Buffer::new().format(number));
            Ok(())
        }
    };
}
