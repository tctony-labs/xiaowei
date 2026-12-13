//! Round-trip one raw Gateway frame for cross-language tests.
use prost::{Message, Name};
use proto_gateway_rs::xiaowei::gateway::v1::Frame;
use std::io::{Read, Write};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    assert_eq!(Frame::full_name(), "xiaowei.gateway.v1.Frame");

    let mut input = Vec::new();
    std::io::stdin().read_to_end(&mut input)?;

    let frame = Frame::decode(input.as_slice())?;
    std::io::stdout().write_all(&frame.encode_to_vec())?;
    Ok(())
}
