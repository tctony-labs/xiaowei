use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use std::sync::{Arc, Mutex};
use xw_platform::focus;

mod sparkle;

#[napi]
pub fn frontmost_process() -> Option<u32> {
    focus::frontmost_process()
}

#[napi(object)]
pub struct WindowSpaceState {
    pub on_active_space: bool,
    pub can_join_all_spaces: bool,
    pub window_number: i64,
    pub collection_behavior: i64,
}

#[cfg(target_os = "macos")]
fn decode_window_handle(handle: &Buffer) -> napi::Result<usize> {
    Ok(usize::from_ne_bytes(handle.as_ref().try_into().map_err(
        |_| napi::Error::from_reason("Invalid window handle length"),
    )?))
}

#[napi]
pub fn window_space_state(handle: Buffer) -> napi::Result<WindowSpaceState> {
    #[cfg(target_os = "macos")]
    {
        let address = decode_window_handle(&handle)?;
        let state = focus::window_space_state(address).map_err(napi::Error::from_reason)?;
        Ok(WindowSpaceState {
            on_active_space: state.on_active_space,
            can_join_all_spaces: state.can_join_all_spaces,
            window_number: state.window_number,
            collection_behavior: state.collection_behavior as i64,
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = handle;
        Ok(WindowSpaceState {
            on_active_space: true,
            can_join_all_spaces: true,
            window_number: 0,
            collection_behavior: 0,
        })
    }
}

#[napi]
pub fn set_window_can_join_all_spaces(handle: Buffer, enabled: bool) -> napi::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let address = decode_window_handle(&handle)?;
        focus::set_window_can_join_all_spaces(address, enabled).map_err(napi::Error::from_reason)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (handle, enabled);
        Ok(())
    }
}

#[napi]
pub struct FocusSnapshot {
    inner: Arc<Mutex<Option<focus::FocusSnapshot>>>,
    process_id: u32,
}

#[napi]
pub async fn capture_focus() -> napi::Result<Option<FocusSnapshot>> {
    tokio::task::spawn_blocking(|| {
        focus::FocusSnapshot::capture().map(|snapshot| FocusSnapshot {
            process_id: snapshot.process_id(),
            inner: Arc::new(Mutex::new(Some(snapshot))),
        })
    })
    .await
    .map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi]
impl FocusSnapshot {
    #[napi(getter)]
    pub fn process_id(&self) -> u32 {
        self.process_id
    }

    #[napi]
    pub fn release(&self) {
        self.inner.lock().unwrap().take();
    }

    #[napi]
    pub async fn restore(&self, expected_process: u32) -> napi::Result<bool> {
        let inner = self.inner.clone();
        tokio::task::spawn_blocking(move || {
            inner
                .lock()
                .unwrap()
                .as_mut()
                .map(|snapshot| snapshot.restore(expected_process))
        })
        .await
        .map_err(|error| napi::Error::from_reason(error.to_string()))?
        .ok_or_else(|| napi::Error::from_reason("Focus snapshot released"))
    }

    #[napi]
    pub async fn is_frontmost(&self) -> napi::Result<bool> {
        let inner = self.inner.clone();
        tokio::task::spawn_blocking(move || {
            inner
                .lock()
                .unwrap()
                .as_ref()
                .map(focus::FocusSnapshot::is_frontmost)
        })
        .await
        .map_err(|error| napi::Error::from_reason(error.to_string()))?
        .ok_or_else(|| napi::Error::from_reason("Focus snapshot released"))
    }
}
