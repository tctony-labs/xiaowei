use std::{
    collections::HashSet,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use prost::Message;
use xw_agent_types::{
    AgentMessage, Attachment, AttachmentId, AttachmentKind, ContentBlock, EntryPayload, SessionId,
};

use crate::{AgentError, AgentService, protocol::*, session::parse_id, workspace};

const MAX_PENDING_UPLOADS: usize = 32;

pub(crate) struct AttachmentStore {
    root: Option<PathBuf>,
    temporary: Mutex<Option<tempfile::TempDir>>,
}

impl AttachmentStore {
    pub(crate) fn new(root: Option<PathBuf>) -> Self {
        Self {
            root,
            temporary: Mutex::new(None),
        }
    }

    fn directory(&self, session: SessionId, create: bool) -> Result<PathBuf, AgentError> {
        let root = match &self.root {
            Some(root) => root.clone(),
            None => {
                let mut temporary = self.temporary.lock().map_err(|_| AgentError::Internal)?;
                if temporary.is_none() {
                    *temporary = Some(tempfile::tempdir().map_err(io_error)?);
                }
                temporary.as_ref().unwrap().path().to_path_buf()
            }
        };
        let parent = root.join("attachments");
        workspace::reject_symlink(&parent)?;
        let directory = parent.join(session.to_string());
        workspace::reject_symlink(&directory)?;
        if create {
            fs::create_dir_all(&directory).map_err(io_error)?;
            sync_directory(&parent)?;
            sync_directory(&root)?;
        }
        Ok(directory)
    }

    pub(crate) fn migrate_legacy(
        &self,
        session: SessionId,
        referenced: &HashSet<AttachmentId>,
    ) -> Result<(), AgentError> {
        let Some(root) = self.root.as_ref().filter(|_| !referenced.is_empty()) else {
            return Ok(());
        };
        let private = self.directory(session, false)?;
        let mut missing = Vec::new();
        for id in referenced {
            let target = private.join(id.to_string());
            workspace::reject_symlink(&target)?;
            if !target.try_exists().map_err(io_error)? {
                missing.push((id, target));
            }
        }
        if missing.is_empty() {
            return Ok(());
        }

        let owned = workspace::owned_path(root, session);
        workspace::reject_symlink(&root.join("quick-chat"))?;
        workspace::reject_symlink(&owned)?;
        let legacy = owned.join("attachments");
        workspace::reject_symlink(&legacy)?;
        if !legacy.try_exists().map_err(io_error)? {
            return Ok(());
        }

        self.directory(session, true)?;
        let mut migrated = 0;
        for (id, target) in missing {
            let source = legacy.join(id.to_string());
            workspace::reject_symlink(&source)?;
            if !source.try_exists().map_err(io_error)? {
                continue;
            }
            let attachment = read_metadata(&source)?;
            if attachment.attachment_id != *id {
                return Err(AgentError::Persistence);
            }
            read_data(&source, &attachment)?;
            fs::rename(source, target).map_err(io_error)?;
            migrated += 1;
        }
        if migrated > 0 {
            sync_directory(&private)?;
            sync_directory(&legacy)?;
            log::debug!("Agent attachments migrated session={session} count={migrated}");
        }
        Ok(())
    }

    fn store(
        &self,
        session: SessionId,
        attachment: &Attachment,
        data: &[u8],
        referenced: &HashSet<AttachmentId>,
    ) -> Result<(), AgentError> {
        if data.len() != attachment.size_bytes as usize || !valid_data(attachment, data) {
            return Err(AgentError::InvalidAttachment("附件内容无效或格式不受支持"));
        }
        let root = self.directory(session, true)?;
        let directory = root.join(attachment.attachment_id.to_string());
        workspace::reject_symlink(&directory)?;
        if directory.try_exists().map_err(io_error)? {
            let stored = read_metadata(&directory)?;
            if &stored == attachment && read_data(&directory, &stored)? == data {
                return sync_directory(&root);
            }
            return Err(AgentError::Conflict("attachment identity"));
        }

        prune_pending(&root, referenced)?;
        let pending = tempfile::Builder::new()
            .prefix(".upload-")
            .tempdir_in(&root)
            .map_err(io_error)?;
        write_synced(&pending.path().join("content"), data)?;
        write_synced(
            &pending.path().join("metadata.pb"),
            &encode(attachment).encode_to_vec(),
        )?;
        sync_directory(pending.path())?;
        fs::rename(pending.path(), &directory).map_err(io_error)?;
        sync_directory(&root)?;
        log::debug!(
            "Agent attachment stored session={session} attachment={} bytes={}",
            attachment.attachment_id,
            attachment.size_bytes,
        );
        Ok(())
    }

    fn attachment_directory(
        &self,
        session: SessionId,
        attachment_id: AttachmentId,
    ) -> Result<PathBuf, AgentError> {
        let directory = self
            .directory(session, false)?
            .join(attachment_id.to_string());
        workspace::reject_symlink(&directory)?;
        Ok(directory)
    }

    pub(crate) fn verify_input(
        &self,
        session: SessionId,
        input: &[AgentUserInput],
    ) -> Result<(), AgentError> {
        for block in input {
            if let Some(agent_user_input::Content::Attachment(attachment)) = &block.content {
                let attachment = decode(attachment)?;
                let directory = self.attachment_directory(session, attachment.attachment_id)?;
                if read_metadata(&directory)? != attachment {
                    return Err(AgentError::Conflict("attachment metadata"));
                }
            }
        }
        Ok(())
    }

    pub(crate) fn prepare_messages(
        &self,
        session: SessionId,
        messages: &mut [AgentMessage],
    ) -> Result<(), AgentError> {
        for message in messages {
            let AgentMessage::User(user) = message else {
                continue;
            };
            for block in &mut user.content {
                let ContentBlock::Attachment(attachment) = block else {
                    continue;
                };
                let directory = self.attachment_directory(session, attachment.attachment_id)?;
                let data = read_data(&directory, attachment)?;
                *block = match attachment.kind {
                    AttachmentKind::Image => ContentBlock::Image {
                        mime_type: attachment.mime_type.clone().ok_or(AgentError::Internal)?,
                        data,
                    },
                    AttachmentKind::File => {
                        let contents =
                            String::from_utf8(data).map_err(|_| AgentError::Persistence)?;
                        ContentBlock::Text {
                            text: format!("Attached file {:?}:\n{contents}", attachment.name),
                            signature: None,
                        }
                    }
                };
            }
        }
        Ok(())
    }

    pub(crate) fn remove_temporary_session(&self, session: SessionId) {
        if self.root.is_some() {
            return;
        }
        if let Ok(temporary) = self.temporary.lock()
            && let Some(root) = temporary.as_ref()
            && let Err(error) =
                fs::remove_dir_all(root.path().join("attachments").join(session.to_string()))
            && error.kind() != std::io::ErrorKind::NotFound
        {
            log::warn!("Agent temporary attachments cleanup failed session={session}: {error}");
        }
    }
}

impl AgentService {
    pub async fn store_attachment(
        &self,
        request: StoreAttachmentRequest,
    ) -> Result<(), AgentError> {
        let attachment = decode(
            request
                .attachment
                .as_ref()
                .ok_or(AgentError::InvalidArgument("attachment"))?,
        )?;
        let _gate = match &self.index {
            Some(index) => Some(index.gate.lock().await),
            None => None,
        };
        let session = self.require(&request.session_id).await?;
        let mut state = self.state()?;
        let loaded = state
            .sessions
            .get_mut(&session)
            .filter(|s| !s.deleted())
            .ok_or(AgentError::NotFound("session"))?;
        loaded.available()?;
        // Repair the committed prefix before deciding which uploads can be removed.
        loaded.prepare_writer()?;
        self.attachments.store(
            session,
            &attachment,
            &request.data,
            &loaded.referenced_attachments,
        )
    }

    pub async fn read_attachment(
        &self,
        request: ReadAttachmentRequest,
    ) -> Result<ReadAttachmentResponse, AgentError> {
        let id = parse_id(&request.attachment_id, "attachment_id")?;
        let _gate = match &self.index {
            Some(index) => Some(index.gate.lock().await),
            None => None,
        };
        let session = self.require(&request.session_id).await?;
        let state = self.state()?;
        state
            .sessions
            .get(&session)
            .filter(|s| !s.deleted())
            .ok_or(AgentError::NotFound("session"))?
            .available()?;
        let directory = self.attachments.attachment_directory(session, id)?;
        let attachment = read_metadata(&directory)?;
        if attachment.attachment_id != id {
            return Err(AgentError::Persistence);
        }
        let data = read_data(&directory, &attachment)?;
        Ok(ReadAttachmentResponse {
            attachment: Some(encode(&attachment)),
            data,
        })
    }
}

pub(crate) fn referenced_ids(payload: &EntryPayload) -> impl Iterator<Item = AttachmentId> + '_ {
    let message = match payload {
        EntryPayload::InputAccepted(input) => Some(&input.message),
        EntryPayload::InputEdited(input) => Some(&input.message),
        _ => None,
    };
    message.into_iter().flat_map(|record| {
        let blocks = match &record.message {
            AgentMessage::User(user) => user.content.as_slice(),
            _ => &[],
        };
        blocks.iter().filter_map(|block| match block {
            ContentBlock::Attachment(attachment) => Some(attachment.attachment_id),
            _ => None,
        })
    })
}

fn prune_pending(root: &Path, referenced: &HashSet<AttachmentId>) -> Result<(), AgentError> {
    let mut pending = Vec::new();
    for entry in fs::read_dir(root).map_err(io_error)? {
        let entry = entry.map_err(io_error)?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.starts_with(".upload-") && entry.file_type().map_err(io_error)?.is_dir() {
            fs::remove_dir_all(entry.path()).map_err(io_error)?;
        } else if let Ok(id) = name.parse::<AttachmentId>()
            && !referenced.contains(&id)
        {
            let path = entry.path();
            workspace::reject_symlink(&path)?;
            let modified = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .map_err(io_error)?;
            pending.push((modified, path));
        }
    }
    if pending.len() >= MAX_PENDING_UPLOADS {
        pending.sort_unstable();
        let count = pending.len() - MAX_PENDING_UPLOADS + 1;
        for (_, path) in pending.into_iter().take(count) {
            fs::remove_dir_all(path).map_err(io_error)?;
        }
        log::debug!("Agent unsubmitted attachments pruned count={count}");
    }
    Ok(())
}

pub(crate) fn decode(attachment: &AgentAttachment) -> Result<Attachment, AgentError> {
    let kind = match AgentAttachmentKind::try_from(attachment.kind) {
        Ok(AgentAttachmentKind::Image) => AttachmentKind::Image,
        Ok(AgentAttachmentKind::File) => AttachmentKind::File,
        _ => return Err(AgentError::InvalidArgument("attachment.kind")),
    };
    let attachment = Attachment {
        attachment_id: parse_id(&attachment.attachment_id, "attachment_id")?,
        kind,
        name: attachment.name.clone(),
        mime_type: attachment.mime_type.clone(),
        size_bytes: attachment.size_bytes,
    };
    if !attachment.valid() {
        return Err(AgentError::InvalidAttachment("附件名称、格式或大小无效"));
    }
    Ok(attachment)
}

pub(crate) fn encode(attachment: &Attachment) -> AgentAttachment {
    AgentAttachment {
        attachment_id: attachment.attachment_id.to_string(),
        kind: match attachment.kind {
            AttachmentKind::Image => AgentAttachmentKind::Image,
            AttachmentKind::File => AgentAttachmentKind::File,
        }
        .into(),
        name: attachment.name.clone(),
        mime_type: attachment.mime_type.clone(),
        size_bytes: attachment.size_bytes,
    }
}

fn valid_data(attachment: &Attachment, data: &[u8]) -> bool {
    match attachment.kind {
        AttachmentKind::File => {
            !data.contains(&0) && !data.starts_with(b"%PDF-") && std::str::from_utf8(data).is_ok()
        }
        AttachmentKind::Image => match attachment.mime_type.as_deref() {
            Some("image/png") => data.starts_with(b"\x89PNG\r\n\x1a\n"),
            Some("image/jpeg") => data.starts_with(b"\xff\xd8\xff"),
            Some("image/webp") => data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP"),
            _ => false,
        },
    }
}

fn read_metadata(directory: &Path) -> Result<Attachment, AgentError> {
    let bytes = read_bounded(&directory.join("metadata.pb"), 1024)?;
    let attachment =
        AgentAttachment::decode(bytes.as_slice()).map_err(|_| AgentError::Persistence)?;
    decode(&attachment).map_err(|_| AgentError::Persistence)
}

fn read_data(directory: &Path, attachment: &Attachment) -> Result<Vec<u8>, AgentError> {
    let bytes = read_bounded(&directory.join("content"), attachment.size_bytes as usize)?;
    if bytes.len() != attachment.size_bytes as usize || !valid_data(attachment, &bytes) {
        return Err(AgentError::Persistence);
    }
    Ok(bytes)
}

fn read_bounded(path: &Path, limit: usize) -> Result<Vec<u8>, AgentError> {
    let metadata = fs::symlink_metadata(path).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => AgentError::NotFound("attachment"),
        _ => io_error(error),
    })?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
        return Err(AgentError::Persistence);
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    File::open(path)
        .map_err(io_error)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    if bytes.len() > limit {
        return Err(AgentError::Persistence);
    }
    Ok(bytes)
}

fn write_synced(path: &Path, data: &[u8]) -> Result<(), AgentError> {
    let mut file = File::create_new(path).map_err(io_error)?;
    file.write_all(data).map_err(io_error)?;
    file.sync_all().map_err(io_error)
}

fn sync_directory(path: &Path) -> Result<(), AgentError> {
    File::open(path)
        .and_then(|f| f.sync_all())
        .map_err(io_error)
}

fn io_error(error: std::io::Error) -> AgentError {
    log::error!("Agent attachment I/O failed: {error}");
    AgentError::Persistence
}
