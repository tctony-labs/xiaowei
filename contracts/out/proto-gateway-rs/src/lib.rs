//! Transport-independent Gateway messages.
pub const FILE_DESCRIPTOR_SET: &[u8] = include_bytes!("gen/descriptor.bin");

pub mod xiaowei {
    pub mod gateway {
        pub mod v1 {
            include!("gen/xiaowei.gateway.v1.rs");
        }
    }
}
