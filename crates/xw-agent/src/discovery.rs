use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use xw_agent_runtime::tools::ToolOutput;
use xw_agent_types::ToolDeclaration;

use crate::{ToolExposure, ToolRegistration};

pub(crate) const NAME: &str = "ToolSearch";

pub(crate) fn declaration() -> ToolDeclaration {
    ToolDeclaration {
        name: NAME.into(),
        description: concat!(
            "Search additional tools by name, source or capability. ",
            "Call matching tools directly in your next response.",
        )
        .into(),
        parameters_json: json!({
            "type": "object",
            "properties": {"query":{"type":"string","minLength":1,"maxLength":256}},
            "required":["query"],
            "additionalProperties":false
        })
        .to_string(),
        constrained_sampling_json: None,
    }
}

fn tokens(text: &str) -> Vec<String> {
    let mut terms = Vec::new();
    let mut word = String::new();
    let mut previous = None;
    for c in text.chars().chain([' ']) {
        if (!c.is_ascii_alphanumeric()
            || c.is_ascii_uppercase() && previous.is_some_and(|p: char| p.is_ascii_lowercase()))
            && !word.is_empty()
        {
            terms.push(std::mem::take(&mut word));
        }
        if c.is_ascii_alphanumeric() {
            word.push(c.to_ascii_lowercase());
        } else if c.is_alphanumeric() {
            terms.push(c.to_string());
            if let Some(p) = previous
                && !p.is_ascii()
                && p.is_alphanumeric()
            {
                terms.push(format!("{p}{c}"));
            }
        }
        previous = Some(c);
    }
    terms
}

struct Document<'a> {
    name: &'a str,
    counts: BTreeMap<String, usize>,
    length: f64,
}

// Build from the current snapshot only, so changed schemas and revoked tools never
// share a stale index across sessions. BM25 parameters k1=1.2, b=0.75.
fn rank<'a>(tools: &'a [ToolRegistration], terms: &BTreeSet<String>) -> Vec<&'a str> {
    let mut docs = Vec::new();
    let mut frequencies = BTreeMap::new();
    let mut total = 0.0;
    for tool in tools
        .iter()
        .filter(|t| t.exposure == ToolExposure::Deferred)
    {
        let decl = &tool.declaration;
        let mut counts = BTreeMap::new();
        let words = tokens(&format!("{} {} {}", decl.name, tool.id, decl.description));
        let length = words.len() as f64;
        total += length;
        for word in words {
            *counts.entry(word).or_default() += 1;
        }
        for term in counts.keys() {
            *frequencies.entry(term.clone()).or_insert(0.0) += 1.0;
        }
        docs.push(Document {
            name: &decl.name,
            counts,
            length,
        });
    }
    let n = docs.len() as f64;
    let mut scored = Vec::new();
    for doc in docs {
        let norm = 1.2 * (0.25 + 0.75 * doc.length * n / total.max(1.0));
        let mut score = 0.0;
        for term in terms {
            if let Some(&count) = doc.counts.get(term) {
                let idf = ((n + 1.0) / (frequencies[term] + 0.5)).ln();
                score += idf * count as f64 * 2.2 / (count as f64 + norm);
            }
        }
        if score > 0.0 {
            scored.push((score, doc.name));
        }
    }
    scored.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(b.1)));
    scored.into_iter().take(5).map(|(_, name)| name).collect()
}

pub(crate) fn search(
    tools: &[ToolRegistration],
    args: &str,
    loaded: &mut Vec<String>,
) -> Result<ToolOutput, String> {
    let invalid = "ToolSearch 需要 1–256 个字符的 query";
    let args = serde_json::from_str::<Value>(args).map_err(|_| invalid)?;
    let fields = args.as_object().filter(|m| m.len() == 1).ok_or(invalid)?;
    let query = fields.get("query").and_then(Value::as_str).ok_or(invalid)?;
    if query.trim().is_empty() || query.chars().count() > 256 {
        return Err(invalid.into());
    }
    let matches = rank(tools, &tokens(query).into_iter().collect());
    let text = if matches.is_empty() {
        "No matching tools.".into()
    } else {
        loaded.extend(matches.iter().map(|name| name.to_string()));
        format!("Matching tools: {}", matches.join(", "))
    };
    Ok(ToolOutput {
        text,
        metadata_json: None,
    })
}

#[test]
fn searches_by_name_source_and_description() {
    let tools = [ToolRegistration::current_time()];
    for query in ["current time", "CurrentTime", "时间", "builtin"] {
        let mut names = vec![];
        search(&tools, &json!({"query":query}).to_string(), &mut names).unwrap();
        assert_eq!(names, ["CurrentTime"]);
    }
    let mut names = vec![];
    assert!(search(&tools, r#"{"query":""}"#, &mut names).is_err());
    search(&tools, r#"{"query":"xyz"}"#, &mut names).unwrap();
    assert!(names.is_empty());
}
