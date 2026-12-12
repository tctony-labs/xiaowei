use security_framework::{
    access_control::{ProtectionMode, SecAccessControl},
    passwords::{
        PasswordOptions, delete_generic_password_options, generic_password,
        set_generic_password_options,
    },
};

use super::SERVICE;

// NSH 的模拟器宿主没有 Xcode 注入的应用标识，Keychain 会返回 -34018。
// 真机由签名配置提供标识，模拟器测试和正常运行使用各自的访问组。
#[cfg(target_abi = "sim")]
mod simulator {
    #[cfg(feature = "fixture")]
    const PLIST: &[u8; include_bytes!("fixture.entitlements").len()] =
        include_bytes!("fixture.entitlements");
    #[cfg(not(feature = "fixture"))]
    const PLIST: &[u8; include_bytes!("simulator.entitlements").len()] =
        include_bytes!("simulator.entitlements");

    #[used]
    #[unsafe(link_section = "__TEXT,__entitlements")]
    static ENTITLEMENTS: [u8; PLIST.len()] = *PLIST;
}

pub(crate) struct Store;

impl Store {
    pub(crate) fn new() -> Result<Self, String> {
        Ok(Self)
    }

    pub(crate) fn read(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        match generic_password(Self::options(key)) {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.code() == -25300 => Ok(None),
            Err(error) => {
                log::warn!("Keychain read failed status={}", error.code());
                Err("无法读取登录信息".into())
            }
        }
    }

    pub(crate) fn write(&self, key: &str, value: &[u8]) -> Result<(), String> {
        let mut options = Self::options(key);
        let protection = SecAccessControl::create_with_protection(
            Some(ProtectionMode::AccessibleAfterFirstUnlockThisDeviceOnly),
            0,
        );
        let result = protection.and_then(|protection| {
            options.set_access_control(protection);
            set_generic_password_options(value, options)
        });
        result.map_err(|error| {
            log::warn!("Keychain write failed status={}", error.code());
            "无法保存登录信息".into()
        })
    }

    pub(crate) fn delete(&self, key: &str) -> Result<(), String> {
        match delete_generic_password_options(Self::options(key)) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == -25300 => Ok(()),
            Err(error) => {
                log::warn!("Keychain delete failed status={}", error.code());
                Err("无法清除登录信息".into())
            }
        }
    }

    fn options(key: &str) -> PasswordOptions {
        let mut options = PasswordOptions::new_generic_password(SERVICE, key);
        options.set_access_synchronized(Some(false));
        options
    }
}
