use crate::{
    settings::{Apply, SettingsError, SettingsService},
    Database,
};
use proto_desktop_rs::xiaowei::desktop::{
    update_settings_request::Change, KvEntry, KvKey, ShortcutBinding, ShortcutConfiguration,
    ThemeMode, UpdateSettingsRequest,
};
use std::sync::{Arc, Mutex};

fn allow() -> Apply {
    Arc::new(|_, _| Box::pin(async { Ok(()) }))
}

#[tokio::test]
async fn source_editor_preference_persists_and_rejects_invalid_updates() {
    use proto_desktop_rs::xiaowei::desktop::{
        update_editor_preference::Choice, CustomEditor, EditorPreset, UpdateEditorPreference,
    };

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("settings.sqlite");
    let database = Arc::new(Database::open(&path).await.unwrap());
    let settings = SettingsService::with_apply(database.clone(), "darwin".into(), allow());
    assert!(settings.get().await.unwrap().source_editor.is_none());

    let custom = CustomEditor {
        open_file: "ecp %file".into(),
        open_at_line: "ecp %file %line".into(),
    };
    for (choice, selected) in [
        (Choice::Custom(custom.clone()), EditorPreset::Custom),
        (Choice::Preset(EditorPreset::Zed as i32), EditorPreset::Zed),
    ] {
        let snapshot = settings
            .update(UpdateSettingsRequest {
                change: Some(Change::SourceEditor(UpdateEditorPreference {
                    choice: Some(choice),
                })),
            })
            .await
            .unwrap();
        let preference = snapshot.source_editor.unwrap();
        assert_eq!(preference.selected(), selected);
        assert_eq!(preference.custom, Some(custom.clone()));
    }

    let invalid = settings
        .update(UpdateSettingsRequest {
            change: Some(Change::SourceEditor(UpdateEditorPreference {
                choice: Some(Choice::Preset(0)),
            })),
        })
        .await;
    assert!(matches!(invalid, Err(SettingsError::InvalidArgument(_))));
    drop(settings);
    database.close().await;

    let reopened = Arc::new(Database::open(&path).await.unwrap());
    let settings = SettingsService::with_apply(reopened, "darwin".into(), allow());
    let saved = settings.get().await.unwrap().source_editor.unwrap();
    assert_eq!(saved.selected(), EditorPreset::Zed);
    assert_eq!(saved.custom, Some(custom));
}

#[tokio::test]
async fn search_settings_keep_keys_private_and_refresh_even_when_redacted_values_are_equal() {
    use proto_desktop_rs::xiaowei::desktop::{
        GetWebSearchRuntimeConfigRequest, WebSearchApiKeyUpdate, WebSearchProvider as Provider,
    };
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("search.sqlite");
    let database = Arc::new(Database::open(&path).await.unwrap());
    let settings = SettingsService::with_apply(database.clone(), "darwin".into(), allow());
    let events = Arc::new(Mutex::new(vec![]));
    let captured = events.clone();
    settings.set_publisher(Arc::new(move |event| captured.lock().unwrap().push(event)));
    let initial = settings.get().await.unwrap().web_search.unwrap();
    assert_eq!(initial.selected_provider, Provider::Bing as i32);
    assert!(initial.configured_providers.is_empty());
    let selected = settings
        .update(UpdateSettingsRequest {
            change: Some(Change::WebSearchProvider(Provider::Tavily as i32)),
        })
        .await
        .unwrap()
        .web_search
        .unwrap();
    assert_eq!(selected.selected_provider, Provider::Tavily as i32);
    assert_eq!(selected.effective_provider, Provider::Bing as i32);
    let runtime = settings
        .web_search_runtime_config(GetWebSearchRuntimeConfigRequest { provider: None })
        .await
        .unwrap();
    assert_eq!(runtime.provider, Provider::Bing as i32);
    assert_eq!(runtime.api_key, None);
    assert!(settings
        .web_search_runtime_config(GetWebSearchRuntimeConfigRequest {
            provider: Some(Provider::Tavily as i32),
        })
        .await
        .is_err());

    for (provider, key) in [
        (Provider::Tavily, "tavily-fixture-a"),
        (Provider::Brave, "brave-fixture"),
        (Provider::Tavily, "tavily-fixture-b"),
    ] {
        settings
            .update(UpdateSettingsRequest {
                change: Some(Change::WebSearchApiKey(WebSearchApiKeyUpdate {
                    provider: provider as i32,
                    api_key: key.into(),
                })),
            })
            .await
            .unwrap();
    }
    let events = events.lock().unwrap().clone();
    assert_eq!(events.len(), 4);
    assert_eq!(events[2], events[3]);
    assert!(!format!("{events:?}").contains("fixture"));
    let runtime = settings
        .web_search_runtime_config(GetWebSearchRuntimeConfigRequest { provider: None })
        .await
        .unwrap();
    assert_eq!(runtime.provider, Provider::Tavily as i32);
    assert_eq!(runtime.api_key.as_deref(), Some("tavily-fixture-b"));
    let stored = database
        .meta_get(KvKey {
            key: "setting.webSearch".into(),
        })
        .await
        .unwrap()
        .json
        .unwrap();
    assert!(!stored.contains("fixture"));
    database.close().await;

    let database = Arc::new(Database::open(&path).await.unwrap());
    let settings = SettingsService::with_apply(database.clone(), "darwin".into(), allow());
    assert_eq!(
        settings
            .web_search_runtime_config(GetWebSearchRuntimeConfigRequest {
                provider: Some(Provider::Brave as i32),
            })
            .await
            .unwrap()
            .api_key
            .as_deref(),
        Some("brave-fixture")
    );
    let deleted = settings
        .update(UpdateSettingsRequest {
            change: Some(Change::WebSearchApiKey(WebSearchApiKeyUpdate {
                provider: Provider::Tavily as i32,
                api_key: String::new(),
            })),
        })
        .await
        .unwrap()
        .web_search
        .unwrap();
    assert_eq!(deleted.selected_provider, Provider::Bing as i32);
    assert_eq!(deleted.configured_providers, [Provider::Brave as i32]);
    for change in [
        Change::WebSearchProvider(0),
        Change::WebSearchProvider(99),
        Change::WebSearchApiKey(WebSearchApiKeyUpdate {
            provider: Provider::Bing as i32,
            api_key: "key".into(),
        }),
        Change::WebSearchApiKey(WebSearchApiKeyUpdate {
            provider: Provider::Brave as i32,
            api_key: "secret\r\nheader".into(),
        }),
    ] {
        assert!(matches!(
            settings
                .update(UpdateSettingsRequest {
                    change: Some(change)
                })
                .await,
            Err(SettingsError::InvalidArgument(_))
        ));
    }
    database.close().await;
}

#[tokio::test]
async fn failed_search_save_never_publishes_or_changes_the_previous_value() {
    use proto_desktop_rs::xiaowei::desktop::WebSearchProvider;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("search.sqlite");
    let database = Arc::new(Database::open(&path).await.unwrap());
    let pool = sqlx::SqlitePool::connect(&format!("sqlite:{}", path.display()))
        .await
        .unwrap();
    let settings = SettingsService::with_apply(database.clone(), "darwin".into(), allow());
    let events = Arc::new(Mutex::new(vec![]));
    let captured = events.clone();
    settings.set_publisher(Arc::new(move |event| captured.lock().unwrap().push(event)));
    sqlx::query(
        "CREATE TRIGGER fail_search BEFORE INSERT ON meta \
         WHEN NEW.key = 'setting.webSearch' BEGIN SELECT RAISE(FAIL, 'fixture'); END",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert!(settings
        .update(UpdateSettingsRequest {
            change: Some(Change::WebSearchProvider(WebSearchProvider::Tavily as i32)),
        })
        .await
        .is_err());
    assert!(events.lock().unwrap().is_empty());
    assert_eq!(
        settings
            .get()
            .await
            .unwrap()
            .web_search
            .unwrap()
            .selected_provider,
        WebSearchProvider::Bing as i32
    );
    database.close().await;
}

#[tokio::test]
async fn old_per_key_values_keep_their_names_and_invalid_values_fall_back() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("settings.sqlite");
    let database = Arc::new(Database::open(&path).await.unwrap());
    database
        .meta_set(KvEntry {
            key: "setting.enableOpenBookmark".into(),
            json: "false".into(),
        })
        .await
        .unwrap();
    database
        .meta_set(KvEntry {
            key: "setting.clipboardAutoPaste".into(),
            json: "true".into(),
        })
        .await
        .unwrap();
    database
        .meta_set(KvEntry {
            key: "setting.clipboardRetentionDays".into(),
            json: "5".into(),
        })
        .await
        .unwrap();
    database
        .meta_set(KvEntry {
            key: "setting.shortcuts".into(),
            json: r#"{"main":["Meta","Meta"],"clipboard":null,"quickChat":null}"#.into(),
        })
        .await
        .unwrap();

    let settings = SettingsService::with_apply(database.clone(), "darwin".into(), allow());
    let snapshot = settings.get().await.unwrap();
    assert_eq!(snapshot.theme, ThemeMode::System as i32);
    assert!(!snapshot.include_chrome_bookmarks);
    assert!(snapshot.clipboard_auto_paste);
    assert_eq!(snapshot.clipboard_retention_days, 30);
    assert_eq!(
        snapshot.shortcuts.unwrap().main.unwrap().keys,
        ["Meta", "Space"]
    );

    database.close().await;
    let reopened = Arc::new(Database::open(&path).await.unwrap());
    let settings = SettingsService::with_apply(reopened.clone(), "darwin".into(), allow());
    assert!(!settings.get().await.unwrap().include_chrome_bookmarks);
    reopened.close().await;
}

#[tokio::test]
async fn writes_one_validated_setting_and_rejects_failed_system_changes() {
    let directory = tempfile::tempdir().unwrap();
    let database = Arc::new(
        Database::open(&directory.path().join("settings.sqlite"))
            .await
            .unwrap(),
    );
    let applied = Arc::new(Mutex::new(Vec::new()));
    let calls = applied.clone();
    let apply: Apply = Arc::new(move |previous, next| {
        let calls = calls.clone();
        Box::pin(async move {
            calls
                .lock()
                .unwrap()
                .push((previous.autostart, next.autostart));
            if next.autostart {
                Err("login item unavailable".into())
            } else {
                Ok(())
            }
        })
    });
    let settings = SettingsService::with_apply(database.clone(), "darwin".into(), apply);

    assert!(settings
        .update(UpdateSettingsRequest {
            change: Some(Change::ClipboardRetentionDays(5)),
        })
        .await
        .is_err_and(|error| matches!(error, SettingsError::InvalidArgument(_))));
    assert!(settings
        .update(UpdateSettingsRequest {
            change: Some(Change::Theme(ThemeMode::Unspecified as i32)),
        })
        .await
        .is_err_and(|error| matches!(error, SettingsError::InvalidArgument(_))));
    assert!(settings
        .update(UpdateSettingsRequest {
            change: Some(Change::Autostart(true)),
        })
        .await
        .is_err());
    assert_eq!(
        applied.lock().unwrap().as_slice(),
        &[(false, true), (true, false)]
    );
    assert_eq!(settings.get().await.unwrap().autostart, false);

    let updated = settings
        .update(UpdateSettingsRequest {
            change: Some(Change::ClipboardAutoPaste(true)),
        })
        .await
        .unwrap();
    assert!(updated.clipboard_auto_paste);
    assert_eq!(
        database
            .meta_get(KvKey {
                key: "setting.clipboardAutoPaste".into(),
            })
            .await
            .unwrap()
            .json,
        Some("true".into())
    );
    assert_eq!(
        database
            .meta_get(KvKey {
                key: "setting.theme".into(),
            })
            .await
            .unwrap()
            .json,
        None
    );
    database.close().await;
}

#[tokio::test]
async fn invalid_shortcuts_are_rejected_before_system_changes() {
    let directory = tempfile::tempdir().unwrap();
    let database = Arc::new(
        Database::open(&directory.path().join("settings.sqlite"))
            .await
            .unwrap(),
    );
    let settings = SettingsService::with_apply(database.clone(), "darwin".into(), allow());

    for keys in [
        vec!["Meta", "Meta"],
        vec!["Meta", "Unknown"],
        vec!["KeyX", "Meta"],
        vec!["Meta", "Shift"],
    ] {
        let shortcuts = ShortcutConfiguration {
            main: Some(ShortcutBinding {
                keys: keys.into_iter().map(str::to_owned).collect(),
            }),
            clipboard: None,
            quick_chat: None,
        };
        assert!(matches!(
            settings
                .update(UpdateSettingsRequest {
                    change: Some(Change::Shortcuts(shortcuts)),
                })
                .await,
            Err(SettingsError::InvalidArgument(_))
        ));
    }
    assert_eq!(
        settings
            .get()
            .await
            .unwrap()
            .shortcuts
            .unwrap()
            .main
            .unwrap()
            .keys,
        ["Meta", "Space"]
    );

    let valid = ShortcutConfiguration {
        main: Some(ShortcutBinding {
            keys: vec!["Meta".into(), "PageUp".into()],
        }),
        clipboard: None,
        quick_chat: None,
    };
    assert!(settings
        .update(UpdateSettingsRequest {
            change: Some(Change::Shortcuts(valid)),
        })
        .await
        .is_ok());
    database.close().await;
}

#[tokio::test]
async fn quick_chat_defaults_and_saved_changes_survive_reopening() {
    for (platform, modifier) in [("darwin", "Meta"), ("linux", "Control")] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("settings.sqlite");
        let database = Arc::new(Database::open(&path).await.unwrap());
        let settings = SettingsService::with_apply(database.clone(), platform.into(), allow());
        let mut shortcuts = settings.get().await.unwrap().shortcuts.unwrap();
        assert_eq!(
            shortcuts.quick_chat.as_ref().unwrap().keys,
            [modifier, "Shift", "KeyC"]
        );

        for binding in [
            Some(ShortcutBinding {
                keys: vec![modifier.into(), "Alt".into(), "KeyQ".into()],
            }),
            None,
        ] {
            shortcuts.quick_chat = binding.clone();
            settings
                .update(UpdateSettingsRequest {
                    change: Some(Change::Shortcuts(shortcuts.clone())),
                })
                .await
                .unwrap();

            let reopened = Arc::new(Database::open(&path).await.unwrap());
            let saved = SettingsService::with_apply(reopened.clone(), platform.into(), allow());
            assert_eq!(saved.get().await.unwrap().shortcuts.unwrap(), shortcuts);
            reopened.close().await;
        }

        database.close().await;
    }
}

#[tokio::test]
async fn isolated_shortcuts_default_to_unbound_and_keep_saved_bindings() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("settings.sqlite");
    let database = Arc::new(Database::open(&path).await.unwrap());
    let isolated = SettingsService::new(database.clone(), "darwin".into(), false);
    let regular = SettingsService::new(database.clone(), "darwin".into(), true);

    let mut expected = regular.get().await.unwrap();
    let regular_shortcuts = expected
        .shortcuts
        .replace(ShortcutConfiguration::default())
        .unwrap();
    assert_eq!(regular_shortcuts.main.unwrap().keys, ["Meta", "Space"]);
    assert_eq!(
        regular_shortcuts.clipboard.unwrap().keys,
        ["Meta", "Shift", "KeyX"]
    );
    assert_eq!(
        regular_shortcuts.quick_chat.unwrap().keys,
        ["Meta", "Shift", "KeyC"]
    );
    assert_eq!(isolated.get().await.unwrap(), expected);

    for json in [r#"{"main":["Space"]}"#, "[]"] {
        database
            .meta_set(KvEntry {
                key: "setting.shortcuts".into(),
                json: json.into(),
            })
            .await
            .unwrap();
        assert_eq!(isolated.get().await.unwrap(), expected);
    }

    database
        .meta_set(KvEntry {
            key: "setting.shortcuts".into(),
            json: r#"{"quickChat":["Meta","Shift","KeyQ"]}"#.into(),
        })
        .await
        .unwrap();
    database.close().await;

    let reopened = Arc::new(Database::open(&path).await.unwrap());
    let isolated = SettingsService::new(reopened.clone(), "darwin".into(), false);
    let shortcuts = isolated.get().await.unwrap().shortcuts.unwrap();
    assert!(shortcuts.main.is_none());
    assert!(shortcuts.clipboard.is_none());
    assert_eq!(
        shortcuts.quick_chat.unwrap().keys,
        ["Meta", "Shift", "KeyQ"]
    );
    reopened.close().await;
}

#[tokio::test]
async fn legacy_shortcuts_without_quick_chat_keep_their_bindings() {
    let directory = tempfile::tempdir().unwrap();
    let database = Arc::new(
        Database::open(&directory.path().join("settings.sqlite"))
            .await
            .unwrap(),
    );
    database
        .meta_set(KvEntry {
            key: "setting.shortcuts".into(),
            json: r#"{"main":null,"clipboard":["Meta","Shift","KeyV"]}"#.into(),
        })
        .await
        .unwrap();
    let settings = SettingsService::with_apply(database.clone(), "darwin".into(), allow());
    let shortcuts = settings.get().await.unwrap().shortcuts.unwrap();
    assert!(shortcuts.main.is_none());
    assert_eq!(shortcuts.clipboard.unwrap().keys, ["Meta", "Shift", "KeyV"]);
    assert!(shortcuts.quick_chat.is_none());
    database.close().await;
}

#[tokio::test]
async fn failed_save_restores_system_state_and_does_not_publish() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("settings.sqlite");
    let database = Arc::new(Database::open(&path).await.unwrap());
    let pool = sqlx::SqlitePool::connect(&format!("sqlite:{}", path.display()))
        .await
        .unwrap();
    sqlx::query(
        "CREATE TRIGGER reject_autostart BEFORE INSERT ON meta \
         WHEN NEW.key = 'setting.autostart' BEGIN SELECT RAISE(FAIL, 'save rejected'); END",
    )
    .execute(&pool)
    .await
    .unwrap();
    let applied = Arc::new(Mutex::new(Vec::new()));
    let calls = applied.clone();
    let apply: Apply = Arc::new(move |previous, next| {
        let calls = calls.clone();
        Box::pin(async move {
            calls
                .lock()
                .unwrap()
                .push((previous.autostart, next.autostart));
            Ok(())
        })
    });
    let settings = SettingsService::with_apply(database.clone(), "darwin".into(), apply);
    let published = Arc::new(Mutex::new(0));
    let events = published.clone();
    settings.set_publisher(Arc::new(move |_| *events.lock().unwrap() += 1));

    assert!(matches!(
        settings
            .update(UpdateSettingsRequest {
                change: Some(Change::Autostart(true))
            })
            .await,
        Err(SettingsError::Operation(_))
    ));
    assert_eq!(
        applied.lock().unwrap().as_slice(),
        &[(false, true), (true, false)]
    );
    assert_eq!(*published.lock().unwrap(), 0);
    assert!(!settings.get().await.unwrap().autostart);
    assert_eq!(
        database
            .meta_get(KvKey {
                key: "setting.autostart".into()
            })
            .await
            .unwrap()
            .json,
        None
    );
    pool.close().await;
    database.close().await;
}

#[tokio::test]
async fn concurrent_updates_keep_both_settings() {
    let directory = tempfile::tempdir().unwrap();
    let database = Arc::new(
        Database::open(&directory.path().join("settings.sqlite"))
            .await
            .unwrap(),
    );
    let settings = SettingsService::with_apply(database.clone(), "darwin".into(), allow());
    let (autostart, clipboard) = tokio::join!(
        settings.update(UpdateSettingsRequest {
            change: Some(Change::Autostart(true))
        }),
        settings.update(UpdateSettingsRequest {
            change: Some(Change::ClipboardAutoPaste(true))
        }),
    );
    autostart.unwrap();
    clipboard.unwrap();
    let snapshot = settings.get().await.unwrap();
    assert!(snapshot.autostart);
    assert!(snapshot.clipboard_auto_paste);
    database.close().await;
}
