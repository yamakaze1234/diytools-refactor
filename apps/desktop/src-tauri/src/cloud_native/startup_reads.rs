//! 启动读取的取消登记以窗口和单次请求 UUID 隔离，不持有凭据或业务内容。
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

type Key = (String, uuid::Uuid);

#[derive(Default)]
struct Entries {
    active: HashMap<Key, Option<oneshot::Sender<()>>>,
    early: HashMap<Key, Instant>,
}

#[derive(Default)]
pub(super) struct StartupReads(Arc<Mutex<Entries>>);

pub(super) struct Registration {
    entries: Arc<Mutex<Entries>>,
    key: Key,
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.active.remove(&self.key);
        }
    }
}

impl StartupReads {
    pub(super) fn register(
        &self,
        window: &str,
        id: uuid::Uuid,
    ) -> Result<(Registration, oneshot::Receiver<()>), &'static str> {
        let key = (window.to_owned(), id);
        let mut entries = self.0.lock().map_err(|_| "NETWORK_OR_RESPONSE_ERROR")?;
        if entries.active.contains_key(&key) {
            return Err("INVALID_REQUEST");
        }
        if entries.early.remove(&key).is_some() {
            return Err("REQUEST_CANCELLED");
        }
        let (tx, rx) = oneshot::channel();
        entries.active.insert(key.clone(), Some(tx));
        Ok((
            Registration {
                entries: self.0.clone(),
                key,
            },
            rx,
        ))
    }

    pub(super) fn cancel(&self, window: &str, id: uuid::Uuid) {
        let key = (window.to_owned(), id);
        let Ok(mut entries) = self.0.lock() else {
            return;
        };
        if let Some(slot) = entries.active.get_mut(&key) {
            if let Some(sender) = slot.take() {
                let _ = sender.send(());
            }
            return;
        }
        // 两个 IPC 可能逆序。仅缓存少量先到的取消标记，迟到的标记自动释放。
        if entries.early.len() >= 128 || entries.early.contains_key(&key) {
            return;
        }
        let stamp = Instant::now();
        entries.early.insert(key.clone(), stamp);
        let registry = Arc::downgrade(&self.0);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(60)).await;
            if let Some(registry) = registry.upgrade() {
                if let Ok(mut entries) = registry.lock() {
                    if entries.early.get(&key) == Some(&stamp) {
                        entries.early.remove(&key);
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_registration_covers_reordering_windows_and_drop() {
        let reads = StartupReads::default();
        let id = uuid::Uuid::new_v4();
        reads.cancel("main", id);
        let (guard, mut other) = reads.register("price-profit", id).unwrap();
        assert!(matches!(
            reads.register("main", id),
            Err("REQUEST_CANCELLED")
        ));
        assert!(reads.register("price-profit", id).is_err());
        assert!(matches!(
            other.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        reads.cancel("price-profit", id);
        reads.cancel("price-profit", id);
        assert_eq!(other.try_recv(), Ok(()));
        drop(guard);
        let entries = reads.0.lock().unwrap();
        assert!(entries.active.is_empty() && entries.early.is_empty());
    }
}
