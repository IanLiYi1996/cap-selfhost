//! A finished meeting's kept audio, uploaded so it becomes a Cap in the
//! signed-in Cap library, where the server transcribes, summarizes and
//! indexes it like any recording. Both sides of the call are mixed onto one
//! timeline first. Only audio the user chose to keep is uploaded; scratch
//! audio never leaves the machine. Servers without the upload endpoint (it is
//! a self-hosted addition) are skipped quietly.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use super::audio_file::{OpusOggWriter, TrackReader, probe_duration_ms};
use super::engine::AudioPart;
use super::timeline::{RATE, samples_to_ms};

/// Where a note remembers the Cap its audio went to.
pub const UPLOAD_KEY: &str = "capUpload";
const START_PATH: &str = "/api/desktop/meetings/upload";
const COMPLETE_PATH: &str = "/api/desktop/meetings/upload/complete";
const PUT_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const BLOCK_SAMPLES: u64 = RATE as u64;

#[derive(Debug)]
pub enum UploadError {
    /// The server has no upload endpoint, or the plan does not allow it.
    Unsupported,
    Failed(String),
}

#[derive(Debug, Clone)]
pub struct Uploaded {
    pub video_id: String,
    pub share_url: String,
}

/// The meeting's length on its timeline, from the files' own durations.
pub fn timeline_ms(parts: &[AudioPart]) -> u64 {
    parts
        .iter()
        .map(|part| samples_to_ms(part.offset_samples) + probe_duration_ms(&part.path).unwrap_or(0))
        .max()
        .unwrap_or(0)
}

/// How much audio the note's last upload had, if it was uploaded.
pub fn uploaded_ms(extra: &std::collections::BTreeMap<String, Value>) -> Option<u64> {
    extra.get(UPLOAD_KEY)?.get("audioMs")?.as_u64()
}

pub fn upload_record(uploaded: &Uploaded, audio_ms: u64) -> Value {
    json!({
        "videoId": uploaded.video_id,
        "shareUrl": uploaded.share_url,
        "audioMs": audio_ms,
    })
}

/// Mixes every part onto one 16 kHz mono timeline as Ogg/Opus at `output`,
/// each part starting at its offset. Returns the mix's length.
pub fn mix(parts: &[AudioPart], output: &Path) -> Result<u64, String> {
    let mut tracks = parts
        .iter()
        .map(|part| {
            TrackReader::open(&part.path).map(|reader| (part.offset_samples, reader, false))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut writer = OpusOggWriter::create(output)?;
    let mut at = 0u64;
    let mut mixed = vec![0f32; BLOCK_SAMPLES as usize];
    while tracks.iter().any(|(_, _, ended)| !ended) {
        mixed.fill(0.0);
        for (offset, reader, ended) in tracks.iter_mut() {
            if *ended || at + BLOCK_SAMPLES <= *offset {
                continue;
            }
            let into = offset.saturating_sub(at);
            let want = BLOCK_SAMPLES - into;
            let samples = reader.read(at.saturating_sub(*offset), want)?;
            if (samples.len() as u64) < want {
                *ended = true;
            }
            for (slot, sample) in mixed[into as usize..].iter_mut().zip(&samples) {
                *slot += sample;
            }
        }
        // The last block ends where the longest track does.
        let len = if tracks.iter().all(|(_, _, ended)| *ended) {
            trailing_len(&mixed)
        } else {
            mixed.len()
        };
        for sample in &mut mixed[..len] {
            *sample = sample.clamp(-1.0, 1.0);
        }
        writer.write(&mixed[..len])?;
        at += BLOCK_SAMPLES;
    }
    writer.finish()?;
    Ok(writer.duration_ms())
}

fn trailing_len(block: &[f32]) -> usize {
    block
        .iter()
        .rposition(|s| *s != 0.0)
        .map_or(0, |last| last + 1)
}

pub fn temp_path(doc_id: &str) -> PathBuf {
    let safe: String = doc_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .take(80)
        .collect();
    std::env::temp_dir().join(format!(
        "cap-meeting-{safe}-{}.ogg",
        super::persist::entropy()
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Started {
    video_id: String,
    raw_file_key: String,
    bucket_id: Option<String>,
    upload: Target,
    share_url: String,
}

#[derive(Deserialize)]
struct Target {
    url: String,
    #[serde(default)]
    headers: std::collections::BTreeMap<String, String>,
}

fn failed(error: impl std::fmt::Display) -> UploadError {
    UploadError::Failed(error.to_string())
}

async fn authed(path: &str, body: Value) -> Result<reqwest::Response, UploadError> {
    crate::auth::authed_request(reqwest::Method::POST, path, Some(body))
        .await
        .map_err(|error| failed(format!("{error:?}")))
}

pub async fn upload(file: &Path, title: &str, audio_ms: u64) -> Result<Uploaded, UploadError> {
    let started = authed(
        START_PATH,
        json!({
            "format": "ogg",
            "title": title.chars().take(255).collect::<String>(),
            "durationSecs": audio_ms as f64 / 1000.0,
        }),
    )
    .await?;
    let status = started.status();
    if matches!(status.as_u16(), 402 | 404 | 405 | 501) {
        return Err(UploadError::Unsupported);
    }
    if !status.is_success() {
        let body = started.text().await.unwrap_or_default();
        return Err(failed(format!("start returned {status}: {body}")));
    }
    let started: Started = started.json().await.map_err(failed)?;

    let bytes = std::fs::read(file).map_err(failed)?;
    let client = reqwest::Client::builder()
        .timeout(PUT_TIMEOUT)
        .build()
        .map_err(failed)?;
    let mut put = client.put(&started.upload.url).body(bytes);
    for (name, value) in &started.upload.headers {
        put = put.header(name, value);
    }
    let put = put.send().await.map_err(failed)?;
    if !put.status().is_success() {
        return Err(failed(format!("storage returned {}", put.status())));
    }

    let completed = authed(
        COMPLETE_PATH,
        json!({
            "videoId": started.video_id,
            "rawFileKey": started.raw_file_key,
            "bucketId": started.bucket_id,
        }),
    )
    .await?;
    if !completed.status().is_success() {
        let status = completed.status();
        let body = completed.text().await.unwrap_or_default();
        return Err(failed(format!("complete returned {status}: {body}")));
    }
    Ok(Uploaded {
        video_id: started.video_id,
        share_url: started.share_url,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use cap_meetings::transcript::Source;

    fn tone(path: &Path, samples: usize, value: f32) {
        let mut writer = OpusOggWriter::create(path).unwrap();
        writer.write(&vec![value; samples]).unwrap();
        writer.finish().unwrap();
    }

    #[test]
    fn mixes_both_sides_at_their_offsets() {
        let dir = tempfile::tempdir().unwrap();
        let mic = dir.path().join("you.ogg");
        let system = dir.path().join("others.ogg");
        tone(&mic, RATE as usize * 2, 0.2);
        tone(&system, RATE as usize, 0.2);
        let parts = vec![
            AudioPart {
                source: Source::Mic,
                path: mic,
                offset_samples: 0,
            },
            AudioPart {
                source: Source::System,
                path: system,
                offset_samples: RATE as u64 * 3,
            },
        ];
        let out = dir.path().join("mix.ogg");
        let ms = mix(&parts, &out).unwrap();
        // The system side starts at 3 s and lasts 1 s; Opus frames round a little.
        assert!((3_900..=4_100).contains(&ms), "{ms}");
        assert!((3_900..=4_100).contains(&probe_duration_ms(&out).unwrap()));
    }

    #[test]
    fn remembers_what_was_uploaded() {
        let mut extra = std::collections::BTreeMap::new();
        assert_eq!(uploaded_ms(&extra), None);
        let uploaded = Uploaded {
            video_id: "v".into(),
            share_url: "https://cap.test/s/v".into(),
        };
        extra.insert(UPLOAD_KEY.into(), upload_record(&uploaded, 61_000));
        assert_eq!(uploaded_ms(&extra), Some(61_000));
    }
}
