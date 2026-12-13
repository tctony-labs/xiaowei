pub struct BindingModule {
    pub name: &'static str,
    pub services: &'static [&'static str],
}

#[rustfmt::skip]
pub const MODULES: &[BindingModule] = &[
    BindingModule {
        name: "server/agent",
        services: &[
            "xiaowei.agent.Agent",
            "xiaowei.agenthost.Mcp",
        ],
    },
    BindingModule {
        name: "mobile/rust",
        services: &[
            "xiaowei.mobile.Account",
            "xiaowei.mobile.Chat",
            "xiaowei.mobile.ConnectionObserver",
        ],
    },
    BindingModule {
        name: "crates/xiaowei-rust/napi",
        services: &[
            "xiaowei.server.Auth",
            "xiaowei.server.Health",
        ],
    },
    BindingModule {
        name: "crates/xw-agent-llm",
        services: &[
            "xiaowei.llm.Llm",
        ],
    },
    BindingModule {
        name: "crates/xiaowei-agent",
        services: &[
            "xiaowei.agent.Agent",
            "xiaowei.desktop.Settings",
            "xiaowei.llm.ModelSettings",
        ],
    },
    BindingModule {
        name: "crates/xw-search",
        services: &[
            "xiaowei.desktop.Search",
            "xiaowei.desktop.App",
            "xiaowei.desktop.System",
        ],
    },
    BindingModule {
        name: "crates/xw-clipboard",
        services: &[
            "xiaowei.desktop.Settings",
            "xiaowei.desktop.Storage",
            "xiaowei.desktop.System",
            "xiaowei.desktop.ClipboardBiz",
            "xiaowei.desktop.ClipboardDao",
        ],
    },
    BindingModule {
        name: "crates/xw-storage",
        services: &[
            "xiaowei.desktop.System",
            "xiaowei.desktop.Shortcuts",
            "xiaowei.desktop.Storage",
            "xiaowei.desktop.KeyValue",
            "xiaowei.desktop.Settings",
            "xiaowei.desktop.ClipboardDao",
        ],
    },
];
