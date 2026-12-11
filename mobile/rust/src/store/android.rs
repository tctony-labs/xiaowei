use std::sync::Arc;

use android_native_keyring_store::Store as AndroidStore;
use keyring_core::{Error, api::CredentialStoreApi};

use super::SERVICE;

pub(crate) struct Store(Arc<AndroidStore>);

impl Store {
    pub(crate) fn new() -> Result<Self, String> {
        AndroidStore::new().map(Self).map_err(|_| {
            log::warn!("Android Keystore initialization failed");
            "无法打开安全存储".into()
        })
    }

    pub(crate) fn read(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        match self
            .0
            .build(SERVICE, key, None)
            .and_then(|entry| entry.get_secret())
        {
            Ok(value) => Ok(Some(value)),
            Err(Error::NoEntry) => Ok(None),
            Err(_) => {
                log::warn!("Android secure storage read failed");
                Err("无法读取登录信息".into())
            }
        }
    }

    pub(crate) fn write(&self, key: &str, value: &[u8]) -> Result<(), String> {
        self.0
            .build(SERVICE, key, None)
            .and_then(|entry| entry.set_secret(value))
            .map_err(|_| {
                log::warn!("Android secure storage write failed");
                "无法保存登录信息".into()
            })
    }

    pub(crate) fn delete(&self, key: &str) -> Result<(), String> {
        match self
            .0
            .build(SERVICE, key, None)
            .and_then(|entry| entry.delete_credential())
        {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(_) => {
                log::warn!("Android secure storage delete failed");
                Err("无法清除登录信息".into())
            }
        }
    }
}
