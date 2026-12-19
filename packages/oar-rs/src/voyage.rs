//! Ordered, synchronous voyage recording and streaming replay.
use crate::*;
use serde::{Deserialize, Serialize};
use std::{
    fs::{File, OpenOptions},
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
};

pub const VOYAGE_FORMAT: &str = "oar-voyage/3";

#[serde_with::skip_serializing_none]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoyageHeader {
    pub runtime: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub service_tier: Option<String>,
    pub cwd: PathBuf,
    pub session_id: String,
    pub started_at: i64,
    pub recorder: String,
}
impl VoyageHeader {
    pub fn new(
        runtime: impl Into<String>,
        session_id: impl Into<String>,
        options: &SessionOptions,
    ) -> Self {
        Self {
            runtime: runtime.into(),
            model: options.model.clone(),
            effort: options.effort.clone(),
            service_tier: options.service_tier.clone(),
            cwd: options.cwd.clone(),
            session_id: session_id.into(),
            started_at: now_ms(),
            recorder: format!("oar-rs/{}", env!("CARGO_PKG_VERSION")),
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum VoyageLine {
    Header {
        format: String,
        #[serde(flatten)]
        header: VoyageHeader,
    },
    Record {
        record: RecordRef,
    },
    End {
        at: i64,
        reason: String,
    },
}
/// Writes each complete line before returning. An interrupted recording has
/// no end line, so consumers can distinguish it from normal shutdown.
pub struct VoyageRecorder<W: Write = File> {
    writer: Option<W>,
}
fn line(w: &mut impl Write, v: &impl Serialize) -> Result<()> {
    let mut bytes = serde_json::to_vec(v)?;
    bytes.push(b'\n');
    w.write_all(&bytes)?;
    w.flush()?;
    Ok(())
}
impl<W: Write> VoyageRecorder<W> {
    pub fn new(mut writer: W, header: VoyageHeader) -> Result<Self> {
        line(
            &mut writer,
            &VoyageLine::Header {
                format: VOYAGE_FORMAT.to_owned(),
                header,
            },
        )?;
        Ok(Self {
            writer: Some(writer),
        })
    }
    pub fn record(&mut self, record: &RawEvent) -> Result<()> {
        #[derive(Serialize)]
        struct Entry<'a> {
            kind: &'static str,
            record: &'a RawEvent,
        }
        if let Some(w) = &mut self.writer {
            line(
                w,
                &Entry {
                    kind: "record",
                    record,
                },
            )?
        }
        Ok(())
    }
    pub fn end(&mut self, reason: impl Into<String>) -> Result<()> {
        if let Some(mut writer) = self.writer.take() {
            line(
                &mut writer,
                &VoyageLine::End {
                    at: now_ms(),
                    reason: reason.into(),
                },
            )?
        }
        Ok(())
    }
}
pub fn open_voyage(path: impl AsRef<Path>, header: VoyageHeader) -> Result<VoyageRecorder> {
    let mut opts = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    VoyageRecorder::new(
        opts.write(true).create(true).truncate(true).open(path)?,
        header,
    )
}
/// A valid prefix is useful for recovery even when the process crashed.
#[derive(Debug)]
pub struct Voyage {
    pub header: VoyageHeader,
    pub records: Vec<RecordRef>,
    pub end: Option<(i64, String)>,
}
pub fn read_voyage(reader: impl BufRead) -> Result<Voyage> {
    let mut lines = reader
        .lines()
        .map(|l: io::Result<String>| -> Result<VoyageLine> { Ok(serde_json::from_str(&l?)?) });
    let Some(VoyageLine::Header { format, header }) = lines.next().transpose()? else {
        return Err(Error::protocol("voyage must begin with a header"));
    };
    if format != VOYAGE_FORMAT {
        return Err(Error::protocol(format!(
            "unsupported voyage format {format}"
        )));
    }
    let mut v = Voyage {
        header,
        records: vec![],
        end: None,
    };
    for l in lines {
        if v.end.is_some() {
            return Err(Error::protocol("unexpected data after voyage end"));
        }
        match l? {
            VoyageLine::Header { .. } => return Err(Error::protocol("duplicate voyage header")),
            VoyageLine::Record { record } => v.records.push(record),
            VoyageLine::End { at, reason } => v.end = Some((at, reason)),
        }
    }
    Ok(v)
}
