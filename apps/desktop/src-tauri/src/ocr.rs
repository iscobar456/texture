//! OCR (handwriting photo -> LaTeX) through the user's own Anthropic or OpenAI API key.

use std::fs;
use std::path::PathBuf;

use serde::Serialize;
use serde_json::{Value, json};
use tauri::ipc::{InvokeBody, Request};

use crate::{header, user_dir};

#[derive(Clone, Copy, Debug, PartialEq)]
enum Provider {
    Anthropic,
    OpenAi,
}

impl Provider {
    fn parse(id: &str) -> Result<Self, String> {
        match id {
            "anthropic" => Ok(Self::Anthropic),
            "openai" => Ok(Self::OpenAi),
            _ => Err(format!("unknown provider {id:?}")),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Anthropic => "Anthropic",
            Self::OpenAi => "OpenAI",
        }
    }

    /// Anthropic's keeps the name from when it was the only one, so saved keys carry over.
    fn key_name(self) -> &'static str {
        match self {
            Self::Anthropic => ".api_key",
            Self::OpenAi => ".api_key.openai",
        }
    }

    /// Adds the provider's way of sending the key. Only ever used on requests to that provider's own host.
    fn authorize(self, req: reqwest::RequestBuilder, key: &str) -> reqwest::RequestBuilder {
        match self {
            Self::Anthropic => req.header("x-api-key", key).header("anthropic-version", "2023-06-01"),
            Self::OpenAi => req.bearer_auth(key),
        }
    }
}

/// Models offered in Settings. Anything else is rejected, so a key can't be pointed at an arbitrary model.
const OCR_MODELS: [(&str, Provider); 6] = [
    ("claude-haiku-5-5", Provider::Anthropic),
    ("claude-sonnet-5-5", Provider::Anthropic),
    ("claude-opus-5-5", Provider::Anthropic),
    ("gpt-6-luna", Provider::OpenAi),
    ("gpt-6.2-sol", Provider::OpenAi),
    ("gpt-6.2-astra", Provider::OpenAi),
];

fn provider_of(model: &str) -> Result<Provider, String> {
    OCR_MODELS
        .iter()
        .find(|(id, _)| *id == model)
        .map(|(_, p)| *p)
        .ok_or_else(|| format!("unknown model {model:?}"))
}

const OCR_PROMPT: &str = "\
You are transcribing a photo of handwritten work (a student's homework on paper or a whiteboard) into LaTeX. \
The output is pasted into the body of an existing document that already has amsmath and amssymb loaded.

Output rules:
- Output only the LaTeX body: no preamble, no \\documentclass, no \\begin{document}, no title or \\section unless \
it is written in the photo, and never wrap the answer in Markdown code fences or add any commentary.
- Text is text. Sentences, problem statements and explanations are ordinary paragraphs, not math. Never put \
prose in a math environment or inside \\text{}.
- Put math in $...$ inline. Use a display environment only for equations that are written on their own line: \
\\[ ... \\] for a single one, and align* only for consecutive equations that are visibly aligned or chained \
(for example successive steps of a derivation).
- Reproduce lists and structure: numbered or lettered parts such as (a), (b) become an enumerate with \\item \
(use \\item[(a)] if the labels matter), and bullets become itemize. Separate paragraphs with a blank line.
- Exercise or problem identifiers, such as \"6.12)\", \"Exercise 6.12\", \"Problem 3\" or \"Q4\", go in bold with \\textbf{}, \
for example \\textbf{6.12)} or \\textbf{Exercise 6.12}, starting the paragraph that holds that problem.
- Transcribe faithfully. Keep the writer's wording and notation. Do not solve, correct, complete or reorder anything.
- Leave out crossed-out work. For a diagram or graph, write a one-line comment such as % [diagram: triangle ABC] \
rather than inventing TikZ.
- Mark anything illegible or uncertain with a % UNSURE comment on the line above it, and give your best guess.";

/// Longest custom prompt accepted from Settings (characters).
const OCR_PROMPT_MAX: usize = 4000;

#[tauri::command]
pub fn ocr_default_prompt() -> &'static str {
    OCR_PROMPT
}

/// Models sometimes wrap the answer in ```latex ... ``` despite being told not to; strip one such wrapper.
fn strip_code_fence(text: &str) -> String {
    let t = text.trim();
    if let Some(rest) = t.strip_prefix("```") {
        if let Some(nl) = rest.find('\n') {
            let (lang, body) = rest.split_at(nl);
            if lang.trim().chars().all(|c| c.is_ascii_alphanumeric()) {
                let body = body.trim_start_matches('\n');
                let body = body.trim_end();
                return body.strip_suffix("```").unwrap_or(body).trim().to_string();
            }
        }
    }
    t.to_string()
}

/// Per-account, device-local. Never synced and never sent anywhere except the provider's own API.
fn key_file(app: &tauri::AppHandle, user: &str, provider: Provider) -> Result<PathBuf, String> {
    Ok(user_dir(app, user)?.join(provider.key_name()))
}

/// Like `write_atomic`, but the file is owner-only from the moment it exists.
fn write_secret(path: &std::path::Path, data: &str) -> Result<(), String> {
    use std::io::Write;
    let mut name = path.file_name().ok_or("bad key path")?.to_os_string();
    name.push(".tmp");
    let tmp = path.with_file_name(name);
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&tmp).map_err(|e| e.to_string())?;
    f.write_all(data.as_bytes()).map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn read_key(app: &tauri::AppHandle, user: &str, provider: Provider) -> Result<String, String> {
    fs::read_to_string(key_file(app, user, provider)?)
        .map(|k| k.trim().to_string())
        .ok()
        .filter(|k| !k.is_empty())
        .ok_or_else(|| format!("No {} API key set. Add one in Settings → Photo OCR.", provider.name()))
}

/// Saves a provider's key, or removes it when `key` is empty. Keys are never returned to the frontend.
#[tauri::command]
pub fn set_api_key(app: tauri::AppHandle, user: String, provider: String, key: String) -> Result<(), String> {
    let path = key_file(&app, &user, Provider::parse(&provider)?)?;
    let key = key.trim();
    if key.is_empty() {
        let _ = fs::remove_file(path);
        return Ok(());
    }
    if key.len() > 300 || !key.is_ascii() || key.contains(char::is_whitespace) {
        return Err("That doesn't look like an API key.".into());
    }
    write_secret(&path, key)
}

#[tauri::command]
pub fn has_api_key(app: tauri::AppHandle, user: String, provider: String) -> Result<bool, String> {
    Ok(key_file(&app, &user, Provider::parse(&provider)?)?.is_file())
}

fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())
}

/// Pulls the provider's error message out of a failed response (both put it at `error.message`).
async fn api_error(provider: Provider, resp: reqwest::Response) -> String {
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or_default();
    let msg = body["error"]["message"].as_str().unwrap_or("request failed");
    let name = provider.name();
    match status.as_u16() {
        401 => format!("The {name} API key was rejected (401). Check it in Settings → Photo OCR."),
        429 => format!("{name}: rate limited or out of credit (429): {msg}"),
        _ => format!("{name} API error ({status}): {msg}"),
    }
}

/// Checks a key with a free call (list models), so no tokens are spent.
#[tauri::command]
pub async fn test_api_key(app: tauri::AppHandle, user: String, provider: String) -> Result<(), String> {
    let provider = Provider::parse(&provider)?;
    let key = read_key(&app, &user, provider)?;
    let url = match provider {
        Provider::Anthropic => "https://api.anthropic.com/v1/models?limit=1",
        Provider::OpenAi => "https://api.openai.com/v1/models",
    };
    let resp = provider
        .authorize(http()?.get(url), &key)
        .send()
        .await
        .map_err(|e| format!("Could not reach {}: {e}", provider.name()))?;
    if resp.status().is_success() { Ok(()) } else { Err(api_error(provider, resp).await) }
}

#[derive(Debug, Serialize)]
pub struct OcrResult {
    latex: String,
    input_tokens: u64,
    output_tokens: u64,
    /// "max_tokens" when the output was cut off; the window says so.
    stop_reason: String,
}

const DECLINED: &str = "The model declined to transcribe this image.";

/// Where to send a transcription and what to send; `image` is a base64 JPEG.
fn request_for(provider: Provider, model: &str, image: &str, prompt: &str) -> (&'static str, Value) {
    match provider {
        Provider::Anthropic => (
            "https://api.anthropic.com/v1/messages",
            json!({
                "model": model,
                "max_tokens": 8192,
                // Transcription needs little reasoning; thinking tokens are billed as output.
                "output_config": { "effort": "low" },
                "messages": [{
                    "role": "user",
                    "content": [
                        { "type": "image", "source": { "type": "base64", "media_type": "image/jpeg", "data": image } },
                        { "type": "text", "text": prompt }
                    ]
                }]
            }),
        ),
        Provider::OpenAi => (
            "https://api.openai.com/v1/responses",
            json!({
                "model": model,
                // Don't keep the photo and answer on OpenAI's side for later retrieval.
                "store": false,
                // This limit covers reasoning as well as the answer, so it is higher than Anthropic's.
                "max_output_tokens": 16000,
                "reasoning": { "effort": "low" },
                "input": [{
                    "role": "user",
                    "content": [
                        { "type": "input_text", "text": prompt },
                        { "type": "input_image", "image_url": format!("data:image/jpeg;base64,{image}"), "detail": "high" }
                    ]
                }]
            }),
        ),
    }
}

/// The `text` of every block of this type, joined.
fn texts<'a>(blocks: impl Iterator<Item = &'a Value>, kind: &str) -> String {
    blocks.filter(|b| b["type"] == kind).filter_map(|b| b["text"].as_str()).collect()
}

fn items(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

fn parse_response(provider: Provider, j: &Value) -> Result<OcrResult, String> {
    let (text, stop_reason) = match provider {
        Provider::Anthropic => {
            let stop = j["stop_reason"].as_str().unwrap_or("");
            if stop == "refusal" {
                return Err(DECLINED.into());
            }
            (texts(items(&j["content"]), "text"), stop.to_string())
        }
        Provider::OpenAi => {
            let parts = || items(&j["output"]).filter(|o| o["type"] == "message").flat_map(|o| items(&o["content"]));
            let reason = j["incomplete_details"]["reason"].as_str().unwrap_or("");
            if reason == "content_filter" || parts().any(|p| p["type"] == "refusal") {
                return Err(DECLINED.into());
            }
            if j["status"] == "failed" {
                let msg = j["error"]["message"].as_str().unwrap_or("request failed");
                return Err(format!("OpenAI API error: {msg}"));
            }
            let stop = if reason == "max_output_tokens" { "max_tokens".to_string() } else { reason.to_string() };
            (texts(parts(), "output_text"), stop)
        }
    };
    let latex = strip_code_fence(&text);
    if latex.is_empty() {
        return Err(if stop_reason == "max_tokens" {
            "The model ran out of output room before writing anything. Try a smaller part of the page.".into()
        } else {
            "The model returned no text.".into()
        });
    }
    Ok(OcrResult {
        latex,
        input_tokens: j["usage"]["input_tokens"].as_u64().unwrap_or(0),
        output_tokens: j["usage"]["output_tokens"].as_u64().unwrap_or(0),
        stop_reason,
    })
}

/// Raw body is a JPEG; headers x-user and x-model say whose key and which model (and so which provider).
#[tauri::command]
pub async fn ocr_image(app: tauri::AppHandle, request: Request<'_>) -> Result<OcrResult, String> {
    use base64::Engine;
    // Copy everything out of the request first, so nothing borrowed is held across an await.
    let (user, model) = (header(&request, "x-user")?, header(&request, "x-model")?);
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw body".into());
    };
    let image = base64::engine::general_purpose::STANDARD.encode(bytes);
    let provider = provider_of(&model)?;
    let key = read_key(&app, &user, provider)?;
    // Optional custom prompt from Settings, base64-encoded because header values can't hold newlines.
    let prompt = match request.headers().get("x-prompt").and_then(|v| v.to_str().ok()) {
        Some(b64) if !b64.is_empty() => {
            let raw = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?;
            let text = String::from_utf8(raw).map_err(|e| e.to_string())?;
            if text.chars().count() > OCR_PROMPT_MAX {
                return Err(format!("The OCR prompt is longer than {OCR_PROMPT_MAX} characters."));
            }
            if text.trim().is_empty() { OCR_PROMPT.to_string() } else { text }
        }
        _ => OCR_PROMPT.to_string(),
    };

    let (url, body) = request_for(provider, &model, &image, &prompt);
    let resp = provider
        .authorize(http()?.post(url), &key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Could not reach {}: {e}", provider.name()))?;
    if !resp.status().is_success() {
        return Err(api_error(provider, resp).await);
    }
    let j: Value = resp.json().await.map_err(|e| e.to_string())?;
    parse_response(provider, &j)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_fences() {
        assert_eq!(strip_code_fence("```latex\nx = 1\n```"), "x = 1");
        assert_eq!(strip_code_fence("```\nx\ny\n```\n"), "x\ny");
        assert_eq!(strip_code_fence("  plain $x$ text "), "plain $x$ text");
        assert_eq!(strip_code_fence("```latex\nx = 1"), "x = 1");
    }

    #[test]
    fn models_map_to_their_provider() {
        assert_eq!(provider_of("claude-sonnet-5-5"), Ok(Provider::Anthropic));
        assert_eq!(provider_of("gpt-6-luna"), Ok(Provider::OpenAi));
        assert!(provider_of("gpt-4o").is_err());
    }

    #[test]
    fn openai_request_is_not_stored() {
        let (url, body) = request_for(Provider::OpenAi, "gpt-6-luna", "QUJD", "transcribe");
        assert!(url.starts_with("https://api.openai.com/"));
        assert_eq!(body["store"], false);
        assert_eq!(body["input"][0]["content"][1]["image_url"], "data:image/jpeg;base64,QUJD");
    }

    #[test]
    fn reads_openai_responses() {
        let message = |content: Value| json!([{ "type": "reasoning" }, { "type": "message", "content": content }]);
        let done = json!({
            "status": "completed",
            "output": message(json!([{ "type": "output_text", "text": "```latex\n$x$\n```" }])),
            "usage": { "input_tokens": 12, "output_tokens": 3 }
        });
        let r = parse_response(Provider::OpenAi, &done).unwrap();
        assert_eq!((r.latex.as_str(), r.input_tokens, r.output_tokens), ("$x$", 12, 3));

        let cut = json!({
            "status": "incomplete",
            "incomplete_details": { "reason": "max_output_tokens" },
            "output": message(json!([{ "type": "output_text", "text": "half" }]))
        });
        assert_eq!(parse_response(Provider::OpenAi, &cut).unwrap().stop_reason, "max_tokens");

        let refused = json!({ "status": "completed", "output": message(json!([{ "type": "refusal", "refusal": "no" }])) });
        assert_eq!(parse_response(Provider::OpenAi, &refused).unwrap_err(), DECLINED);
        assert!(parse_response(Provider::OpenAi, &json!({ "status": "completed", "output": [] })).is_err());
    }
}
