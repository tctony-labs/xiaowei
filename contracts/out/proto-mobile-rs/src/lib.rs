pub const FILE_DESCRIPTOR_SET: &[u8] = include_bytes!("gen/descriptor.bin");

pub mod xiaowei {
    pub mod mobile {
        include!("gen/xiaowei.mobile.rs");
    }
}
