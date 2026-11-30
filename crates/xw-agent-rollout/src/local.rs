use std::{
    fs::{self, File, OpenOptions},
    io::{Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

use chrono::{DateTime, Datelike};
use xw_agent_types::{
    AgentMessage, ContentBlock, EntryId, EntryPayload, JournalEntry, PermissionMode, Sequence,
    SessionId, encode_entry,
};

use crate::{Repair, Result, RolloutError, recovery::read_and_repair, writer_lock::WriterLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriterState {
    Ready,
    NeedsCheck,
}

pub struct RolloutStore {
    root: PathBuf,
}

impl RolloutStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn create(
        &self,
        id: SessionId,
        created_at_ms: i64,
        meta: xw_agent_types::SessionMeta,
    ) -> Result<Journal> {
        self.create_with_cwd(id, created_at_ms, meta, None)
    }

    pub fn create_with_cwd(
        &self,
        id: SessionId,
        created_at_ms: i64,
        meta: xw_agent_types::SessionMeta,
        cwd: Option<String>,
    ) -> Result<Journal> {
        let path = self.registered_path(id, created_at_ms)?;
        let directory = path.parent().expect("session path has a directory");
        fs::create_dir_all(directory)?;
        let lock = self.lock(id)?;
        let file = OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .open(&path)?;
        let mut journal = Journal {
            id,
            root: self.root.clone(),
            path: path.clone(),
            file,
            _lock: lock,
            entries: Vec::new(),
            released: 0,
            committed_bytes: 0,
            state: WriterState::Ready,
            #[cfg(any(test, feature = "test-support"))]
            fault: None,
        };
        let initialized = journal
            .append(EntryPayload::SessionHeader { cwd }, created_at_ms)
            .and_then(|_| journal.append(EntryPayload::Meta(meta), created_at_ms));
        if let Err(error) = initialized {
            fs::remove_file(&journal.path)?;
            return Err(error);
        }
        // Persist the directory entry after both initialization records.
        #[cfg(unix)]
        File::open(directory)?.sync_all()?;
        Ok(journal)
    }

    pub fn open(&self, id: SessionId) -> Result<(Journal, Repair)> {
        let lock = self.lock(id)?;
        let path = self.locate(id)?;
        self.open_path(id, lock, path)
    }

    pub fn open_registered(&self, id: SessionId, created_at_ms: i64) -> Result<(Journal, Repair)> {
        let path = self.registered_path(id, created_at_ms)?;
        let lock = self.lock(id)?;
        if !path.symlink_metadata()?.is_file() {
            return Err(RolloutError::InvalidHistory);
        }
        self.open_path(id, lock, path)
    }

    fn open_path(
        &self,
        id: SessionId,
        lock: WriterLock,
        path: PathBuf,
    ) -> Result<(Journal, Repair)> {
        let mut file = OpenOptions::new().read(true).write(true).open(&path)?;
        let (entries, repair) = read_and_repair(&mut file, &path, id)?;
        if entries.is_empty() {
            return Err(RolloutError::InvalidHistory);
        }
        let committed_bytes = file.metadata()?.len();
        file.seek(SeekFrom::End(0))?;
        Ok((
            Journal {
                id,
                root: self.root.clone(),
                path,
                file,
                _lock: lock,
                entries,
                released: 0,
                committed_bytes,
                state: WriterState::Ready,
                #[cfg(any(test, feature = "test-support"))]
                fault: None,
            },
            repair,
        ))
    }

    fn registered_path(&self, id: SessionId, created_at_ms: i64) -> Result<PathBuf> {
        if created_at_ms < 0 {
            return Err(RolloutError::InvalidHistory);
        }
        let date =
            DateTime::from_timestamp_millis(created_at_ms).ok_or(RolloutError::InvalidHistory)?;
        let parts = [
            "sessions".into(),
            format!("{:04}", date.year()),
            format!("{:02}", date.month()),
        ];
        let mut directory = self.root.clone();
        for part in &parts {
            directory.push(part);
            match directory.symlink_metadata() {
                Ok(meta) if meta.is_dir() && !meta.is_symlink() => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                _ => return Err(RolloutError::InvalidHistory),
            }
        }
        Ok(directory.join(format!("{id}.jsonl")))
    }

    /// Claim only known owned files; do not read history or enumerate directories.
    pub fn claim_registered(&self, id: SessionId, created_at_ms: i64) -> Result<SessionFiles> {
        Ok(SessionFiles {
            root: self.root.clone(),
            path: self.registered_path(id, created_at_ms)?,
            id,
            _lock: self.lock(id)?,
        })
    }

    /// SQLite already owns the deleting state. No permanent deletion marker.
    pub fn delete_registered(&self, id: SessionId, created_at_ms: i64) -> Result<()> {
        self.claim_registered(id, created_at_ms)?.delete()
    }

    fn lock(&self, id: SessionId) -> Result<WriterLock> {
        let directory = self.root.join("locks");
        fs::create_dir_all(&directory)?;
        WriterLock::acquire(&directory.join(format!("{id}.lock")))
    }

    pub fn session_ids(&self) -> Result<Vec<SessionId>> {
        let directory = self.root.join("sessions");
        if !directory.exists() {
            return Ok(Vec::new());
        }
        let mut ids = Vec::new();
        for year in fs::read_dir(directory)? {
            let year = year?;
            if !year.file_type()?.is_dir() {
                continue;
            }
            for month in fs::read_dir(year.path())? {
                let month = month?;
                if !month.file_type()?.is_dir() {
                    continue;
                }
                for file in fs::read_dir(month.path())? {
                    let file = file?;
                    if !file.file_type()?.is_file()
                        || file.path().extension().is_none_or(|ext| ext != "jsonl")
                    {
                        continue;
                    }
                    if let Some(id) = file
                        .path()
                        .file_stem()
                        .and_then(|stem| stem.to_str())
                        .and_then(|stem| stem.parse().ok())
                        && !self
                            .root
                            .join("deletions")
                            .join(format!("{id}.json"))
                            .exists()
                    {
                        ids.push(id);
                    }
                }
            }
        }
        ids.sort();
        ids.dedup();
        Ok(ids)
    }

    fn locate(&self, id: SessionId) -> Result<PathBuf> {
        for year in fs::read_dir(self.root.join("sessions"))? {
            let year = year?;
            if !year.file_type()?.is_dir() {
                continue;
            }
            for month in fs::read_dir(year.path())? {
                let month = month?;
                if !month.file_type()?.is_dir() {
                    continue;
                }
                let path = month.path().join(format!("{id}.jsonl"));
                if path.symlink_metadata().is_ok_and(|meta| meta.is_file()) {
                    return Ok(path);
                }
            }
        }
        Err(std::io::Error::from(std::io::ErrorKind::NotFound).into())
    }
}

/// File ownership held across the caller's directory transaction.
pub struct SessionFiles {
    root: PathBuf,
    path: PathBuf,
    id: SessionId,
    _lock: WriterLock,
}

impl SessionFiles {
    pub fn delete(&self) -> Result<()> {
        delete_files(&self.root, &self.path, self.id)
    }
}

fn delete_files(root: &Path, path: &Path, id: SessionId) -> Result<()> {
    for path in [
        path.with_extension("permission-mode"),
        path.with_extension("permission-next"),
    ] {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    match fs::remove_file(path) {
        Ok(()) => {
            #[cfg(unix)]
            File::open(path.parent().ok_or(RolloutError::InvalidHistory)?)?.sync_all()?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    for folder in ["quick-chat", "attachments"] {
        let parent = root.join(folder);
        if parent
            .symlink_metadata()
            .is_ok_and(|meta| meta.is_symlink())
        {
            return Err(RolloutError::InvalidHistory);
        }
        let owned = parent.join(id.to_string());
        match owned.symlink_metadata() {
            Ok(meta) if meta.is_dir() && !meta.is_symlink() => fs::remove_dir_all(owned)?,
            Ok(_) => fs::remove_file(owned)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

pub struct Journal {
    id: SessionId,
    root: PathBuf,
    path: PathBuf,
    file: File,
    _lock: WriterLock,
    entries: Vec<JournalEntry>,
    released: usize,
    committed_bytes: u64,
    state: WriterState,
    #[cfg(any(test, feature = "test-support"))]
    fault: Option<(usize, TestFault)>,
}

impl Journal {
    #[cfg(feature = "test-support")]
    #[doc(hidden)]
    pub fn fail_next_append(&mut self, fault: TestFault) {
        self.fail_append_after(0, fault);
    }

    #[cfg(feature = "test-support")]
    #[doc(hidden)]
    pub fn fail_append_after(&mut self, successful_appends: usize, fault: TestFault) {
        self.fault = Some((successful_appends, fault));
    }

    pub fn delete(&mut self, deleted_at_ms: i64) -> Result<()> {
        let directory = self.root.join("deletions");
        fs::create_dir_all(&directory)?;
        let marker = xw_agent_types::DeletionMarker {
            schema_version: 1,
            session_id: self.id,
            journal_relpath: self
                .path
                .strip_prefix(&self.root)
                .map_err(|_| RolloutError::InvalidHistory)?
                .to_string_lossy()
                .replace('\\', "/"),
            workspace_relpath: format!("quick-chat/{}", self.id),
            deleted_at_ms,
            committed_sequence: Sequence(self.entries.len() as u64),
        };
        let encoded = xw_agent_types::encode_deletion_marker(&marker)
            .map_err(|_| RolloutError::InvalidHistory)?;
        let marker_path = directory.join(format!("{}.json", self.id));
        let temporary = directory.join(format!("{}.tmp", self.id));
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&temporary)?;
        file.write_all(encoded.as_bytes())?;
        file.sync_all()?;
        fs::rename(temporary, marker_path)?;
        #[cfg(unix)]
        File::open(&directory)?.sync_all()?;
        delete_files(&self.root, &self.path, self.id)?;
        Ok(())
    }

    /// After release_completed_contents, archived records only retain codec and
    /// validation data. Restore the full prefix before rebuilding model or display state.
    pub fn entries(&self) -> &[JournalEntry] {
        &self.entries
    }

    /// Drops large committed fields before the latest Run. Keep its contents for
    /// Continue and context sampling. Accepted inputs and original tool arguments
    /// remain available for queue dispatch and validation of subsequent appends.
    /// The caller must only invoke this with no active Run or Generate.
    pub fn release_completed_contents(&mut self) {
        let end = self
            .entries
            .iter()
            .rposition(|entry| matches!(entry.payload, EntryPayload::RunStarted(_)))
            .unwrap_or(0);
        for entry in &mut self.entries[self.released..end] {
            match &mut entry.payload {
                EntryPayload::Message(message) => release_message(&mut message.message),
                EntryPayload::ToolOutcome(outcome) => {
                    release_message(&mut outcome.result.message);
                    outcome.metadata_json = None;
                }
                EntryPayload::RunStarted(run) => run.context.tools = Vec::new(),
                EntryPayload::GenStarted(generation) => {
                    if let Some(context) = &mut generation.context {
                        context.tools = Vec::new();
                    }
                }
                _ => {}
            }
        }
        self.released = end;
    }

    /// Used by failure recovery, which needs the original committed payloads.
    pub fn restore_completed_contents(&mut self) -> Result<()> {
        if self.released == 0 {
            return Ok(());
        }
        let (entries, _) = read_and_repair(&mut self.file, &self.path, self.id)?;
        self.file.seek(SeekFrom::End(0))?;
        self.entries = entries;
        self.released = 0;
        Ok(())
    }
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn state(&self) -> WriterState {
        self.state
    }

    pub fn permission_mode(&self) -> Result<Option<PermissionMode>> {
        match fs::read(self.path.with_extension("permission-mode")) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|error| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, error).into()
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// Publish only after the staged value is synced. Cold open ignores the staging file.
    pub fn set_permission_mode(&mut self, mode: PermissionMode) -> Result<()> {
        if self.state == WriterState::NeedsCheck {
            return Err(RolloutError::NeedsCheck);
        }
        let committed = self.path.with_extension("permission-mode");
        let staged = self.path.with_extension("permission-next");
        match fs::remove_file(&staged) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&staged)?;
        let encoded = serde_json::to_string(&mode).map_err(std::io::Error::other)?;
        let result = write_synced_line(
            &mut file,
            encoded.as_bytes(),
            #[cfg(any(test, feature = "test-support"))]
            self.take_write_fault(),
        );
        drop(file);
        if let Err(error) = result.and_then(|()| fs::rename(&staged, &committed)) {
            let _ = fs::remove_file(staged);
            return Err(error.into());
        }
        Ok(())
    }

    pub fn append(&mut self, payload: EntryPayload, timestamp_ms: i64) -> Result<JournalEntry> {
        if self.state == WriterState::NeedsCheck {
            return Err(RolloutError::NeedsCheck);
        }
        let entry = JournalEntry {
            schema_version: xw_agent_types::HISTORY_VERSION,
            session_id: self.id,
            entry_id: EntryId::new(),
            sequence: Sequence(self.entries.len() as u64 + 1),
            timestamp_ms,
            payload,
        };
        self.append_entry(entry)
    }

    /// Accept caller-owned stable entry identity, preserving references across a group.
    pub fn append_entry(&mut self, entry: JournalEntry) -> Result<JournalEntry> {
        if self.state == WriterState::NeedsCheck {
            return Err(RolloutError::NeedsCheck);
        }
        xw_agent_types::validate_entry(&entry)?;
        let encoded =
            encode_entry(&entry, &self.entries).map_err(|_| RolloutError::InvalidHistory)?;
        // Keep the live cache identical to replay, including fields derived by the compact codec.
        let entry = xw_agent_types::decode_entry(&encoded, &self.entries)
            .map_err(|_| RolloutError::InvalidHistory)?;
        #[cfg(any(test, feature = "test-support"))]
        let fault = self.take_write_fault();
        let result = write_synced_line(
            &mut self.file,
            encoded.as_bytes(),
            #[cfg(any(test, feature = "test-support"))]
            fault,
        );
        if let Err(error) = result {
            self.state = WriterState::NeedsCheck;
            return Err(error.into());
        }
        self.committed_bytes += encoded.len() as u64 + 1;
        self.entries.push(entry.clone());
        Ok(entry)
    }

    #[cfg(any(test, feature = "test-support"))]
    fn take_write_fault(&mut self) -> Option<TestFault> {
        let (remaining, _) = self.fault.as_mut()?;
        if *remaining == 0 {
            return self.fault.take().map(|(_, fault)| fault);
        }
        *remaining -= 1;
        None
    }

    // Used only after a known local write failure. Even a complete line whose sync failed
    // is uncommitted; do not promote it by reopening and scanning it as ordinary history.
    pub fn check_after_failure(&mut self) -> Result<Repair> {
        if self.state == WriterState::Ready {
            return Ok(Repair::default());
        }
        self.file.seek(SeekFrom::Start(self.committed_bytes))?;
        let mut tail = Vec::new();
        std::io::Read::read_to_end(&mut self.file, &mut tail)?;
        let diagnostic_path = if tail.is_empty() {
            None
        } else {
            let path = self
                .path
                .with_extension(format!("jsonl.tail-{}", EntryId::new()));
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&path)?;
            file.write_all(&tail)?;
            file.sync_all()?;
            Some(path)
        };
        self.file.set_len(self.committed_bytes)?;
        self.file.sync_data()?;
        let (entries, _) = read_and_repair(&mut self.file, &self.path, self.id)?;
        self.file.seek(SeekFrom::End(0))?;
        self.entries = entries;
        self.released = 0;
        self.state = WriterState::Ready;
        Ok(Repair {
            discarded_bytes: tail.len() as u64,
            diagnostic_path,
        })
    }
}

fn release_message(message: &mut AgentMessage) {
    let blocks = match message {
        AgentMessage::User(message) => &mut message.content,
        AgentMessage::Assistant(message) => &mut message.content,
        AgentMessage::ToolResult(message) => {
            message.details_json = None;
            &mut message.content
        }
        AgentMessage::SystemContext { .. } => return,
    };
    for block in blocks {
        match block {
            ContentBlock::Text { text, signature }
            | ContentBlock::Thinking {
                text, signature, ..
            } => {
                *text = String::new();
                *signature = None;
            }
            ContentBlock::ToolCall {
                thought_signature, ..
            } => *thought_signature = None,
            ContentBlock::Image { data, .. } => *data = vec![0],
            ContentBlock::Attachment(_) => {}
        }
    }
}

fn write_synced_line(
    file: &mut File,
    encoded: &[u8],
    #[cfg(any(test, feature = "test-support"))] fault: Option<TestFault>,
) -> std::io::Result<()> {
    #[cfg(any(test, feature = "test-support"))]
    if let Some(fault) = fault {
        match fault {
            TestFault::BeforeWrite => {}
            TestFault::Partial => file.write_all(&encoded[..encoded.len() / 2])?,
            TestFault::AfterLine | TestFault::Sync => {
                file.write_all(encoded)?;
                file.write_all(b"\n")?;
                if matches!(fault, TestFault::Sync) {
                    file.flush()?;
                }
            }
        }
        return Err(std::io::Error::from(std::io::ErrorKind::StorageFull));
    }
    file.write_all(encoded)?;
    file.write_all(b"\n")?;
    file.flush()?;
    file.sync_data()
}

#[cfg(any(test, feature = "test-support"))]
#[derive(Clone, Copy)]
pub enum TestFault {
    BeforeWrite,
    Partial,
    AfterLine,
    Sync,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_writes_keep_the_confirmed_prefix_and_require_an_explicit_check() {
        for fault in [
            TestFault::BeforeWrite,
            TestFault::Partial,
            TestFault::AfterLine,
            TestFault::Sync,
        ] {
            let directory = tempfile::tempdir().unwrap();
            let entries =
                xw_agent_types::decode_history(include_str!("../tests/fixtures/basic.jsonl"))
                    .unwrap();
            let EntryPayload::Meta(meta) = &entries[1].payload else {
                panic!()
            };
            let store = RolloutStore::new(directory.path());
            let mut journal = store
                .create(entries[0].session_id, entries[0].timestamp_ms, meta.clone())
                .unwrap();
            let confirmed = fs::read(journal.path()).unwrap();
            journal.fault = Some((0, fault));
            assert!(
                journal
                    .append(entries[2].payload.clone(), entries[2].timestamp_ms)
                    .is_err()
            );
            assert_eq!(journal.entries().len(), 2);
            assert_eq!(journal.state(), WriterState::NeedsCheck);
            assert!(matches!(
                journal.append(entries[2].payload.clone(), 1000),
                Err(RolloutError::NeedsCheck)
            ));
            journal.check_after_failure().unwrap();
            assert_eq!(fs::read(journal.path()).unwrap(), confirmed);
            journal
                .append(entries[2].payload.clone(), entries[2].timestamp_ms)
                .unwrap();
            assert_eq!(journal.entries()[2].sequence, Sequence(3));
        }
    }
}
