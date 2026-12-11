#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "ios")]
mod ios;

#[cfg(target_os = "android")]
pub(crate) use android::Store;
#[cfg(target_os = "ios")]
pub(crate) use ios::Store;

#[cfg(all(
    any(target_os = "ios", target_os = "android"),
    not(feature = "fixture")
))]
const SERVICE: &str = "com.tctony.xiaowei.nsh.session";
#[cfg(all(any(target_os = "ios", target_os = "android"), feature = "fixture"))]
const SERVICE: &str = "com.tctony.xiaowei.nsh.fixture";

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[derive(Default)]
pub(crate) struct Store;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
impl Store {
    pub(crate) fn new() -> Result<Self, String> {
        Err("当前平台不支持移动端安全存储".into())
    }

    pub(crate) fn read(&self, _: &str) -> Result<Option<Vec<u8>>, String> {
        Err("无法读取登录信息".into())
    }

    pub(crate) fn write(&self, _: &str, _: &[u8]) -> Result<(), String> {
        Err("无法保存登录信息".into())
    }

    pub(crate) fn delete(&self, _: &str) -> Result<(), String> {
        Err("无法清除登录信息".into())
    }
}
