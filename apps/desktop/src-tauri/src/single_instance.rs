use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[cfg(windows)]
mod platform {
    use super::*;
    use std::ptr::{null, null_mut};
    use std::sync::Mutex;
    use std::thread;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, CreateMutexW, OpenEventW, SetEvent, WaitForSingleObject, EVENT_MODIFY_STATE,
        INFINITE,
    };

    const MUTEX_NAME: &str = "Local\\WhiteboardDesktopSingleInstanceMutex";
    const WAKE_EVENT_NAME: &str = "Local\\WhiteboardDesktopWakeEvent";

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub struct SingleInstanceGuard {
        mutex_handle: HANDLE,
        wake_event: HANDLE,
        stopping: Arc<AtomicBool>,
        listener: Mutex<Option<thread::JoinHandle<()>>>,
    }

    unsafe impl Send for SingleInstanceGuard {}
    unsafe impl Sync for SingleInstanceGuard {}

    impl SingleInstanceGuard {
        /// Acquires the per-user single-instance lock.
        /// Returns `None` if an existing Whiteboard instance is already running
        /// (after signaling it to restore and focus its window).
        pub fn acquire_or_notify_existing() -> Option<Self> {
            Self::acquire_or_notify_with_names(MUTEX_NAME, WAKE_EVENT_NAME)
        }

        fn acquire_or_notify_with_names(mutex_name: &str, event_name: &str) -> Option<Self> {
            let mutex_w = to_wide_null(mutex_name);
            let event_w = to_wide_null(event_name);

            unsafe {
                // Create or open the auto-reset wake event BEFORE acquiring the mutex so
                // a concurrent secondary launch can never observe ERROR_ALREADY_EXISTS on
                // the mutex before the wake event exists in the kernel namespace.
                let mut wake_event = CreateEventW(null(), 0, 0, event_w.as_ptr());

                let mutex = CreateMutexW(null(), 0, mutex_w.as_ptr());
                if mutex.is_null() {
                    if !wake_event.is_null() {
                        CloseHandle(wake_event);
                    }
                    // Fail open if OS refuses mutex creation so app remains usable.
                    return Some(Self {
                        mutex_handle: null_mut(),
                        wake_event: null_mut(),
                        stopping: Arc::new(AtomicBool::new(false)),
                        listener: Mutex::new(None),
                    });
                }

                if GetLastError() == ERROR_ALREADY_EXISTS {
                    if wake_event.is_null() {
                        wake_event = OpenEventW(EVENT_MODIFY_STATE, 0, event_w.as_ptr());
                    }
                    if !wake_event.is_null() {
                        let _ = SetEvent(wake_event);
                        CloseHandle(wake_event);
                    }
                    CloseHandle(mutex);
                    return None;
                }

                Some(Self {
                    mutex_handle: mutex,
                    wake_event,
                    stopping: Arc::new(AtomicBool::new(false)),
                    listener: Mutex::new(None),
                })
            }
        }

        pub fn start_wake_listener<F>(&self, on_wake: F)
        where
            F: Fn() + Send + 'static,
        {
            if self.wake_event.is_null() {
                return;
            }
            let event_raw = self.wake_event as isize;
            let stopping = self.stopping.clone();

            let handle = thread::spawn(move || loop {
                let wait = unsafe { WaitForSingleObject(event_raw as HANDLE, INFINITE) };
                if stopping.load(Ordering::SeqCst) || wait != WAIT_OBJECT_0 {
                    break;
                }
                on_wake();
            });

            if let Ok(mut guard) = self.listener.lock() {
                *guard = Some(handle);
            }
        }

        pub fn shutdown(&self) {
            self.stopping.store(true, Ordering::SeqCst);
            if !self.wake_event.is_null() {
                unsafe {
                    let _ = SetEvent(self.wake_event);
                }
            }
        }
    }

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            self.shutdown();
            if let Ok(mut guard) = self.listener.lock() {
                if let Some(handle) = guard.take() {
                    let _ = handle.join();
                }
            }
            unsafe {
                if !self.wake_event.is_null() {
                    CloseHandle(self.wake_event);
                    self.wake_event = null_mut();
                }
                if !self.mutex_handle.is_null() {
                    CloseHandle(self.mutex_handle);
                    self.mutex_handle = null_mut();
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::mpsc;
        use std::time::Duration;

        fn test_names(tag: &str) -> (String, String) {
            let pid = std::process::id();
            (
                format!("Local\\WhiteboardTestMutex_{pid}_{tag}"),
                format!("Local\\WhiteboardTestWake_{pid}_{tag}"),
            )
        }

        #[test]
        fn secondary_notifies_primary_even_before_listener_starts() {
            let (mutex_name, event_name) = test_names("early_wake");
            let primary =
                SingleInstanceGuard::acquire_or_notify_with_names(&mutex_name, &event_name)
                    .expect("primary should acquire single-instance lock");

            // Simulate a second launch arriving immediately after primary acquired the lock,
            // before primary has even started its wake listener thread.
            let secondary =
                SingleInstanceGuard::acquire_or_notify_with_names(&mutex_name, &event_name);
            assert!(secondary.is_none(), "secondary must exit after signaling primary");

            let (tx, rx) = mpsc::channel();
            primary.start_wake_listener(move || {
                let _ = tx.send(());
            });

            assert!(
                rx.recv_timeout(Duration::from_secs(2)).is_ok(),
                "primary must still receive the queued wake signal"
            );
            drop(primary);
        }

        #[test]
        fn secondary_wakes_running_listener_and_lock_reacquires_after_drop() {
            let (mutex_name, event_name) = test_names("live_wake");
            let primary =
                SingleInstanceGuard::acquire_or_notify_with_names(&mutex_name, &event_name)
                    .expect("primary should acquire single-instance lock");

            let (tx, rx) = mpsc::channel();
            primary.start_wake_listener(move || {
                let _ = tx.send(());
            });

            assert!(
                SingleInstanceGuard::acquire_or_notify_with_names(&mutex_name, &event_name)
                    .is_none()
            );
            assert!(
                rx.recv_timeout(Duration::from_secs(2)).is_ok(),
                "running listener should wake on secondary launch"
            );

            drop(primary);

            let next_primary =
                SingleInstanceGuard::acquire_or_notify_with_names(&mutex_name, &event_name);
            assert!(
                next_primary.is_some(),
                "new instance should acquire lock after previous primary exits"
            );
        }
    }
}

#[cfg(not(windows))]
mod platform {
    pub struct SingleInstanceGuard;

    impl SingleInstanceGuard {
        pub fn acquire_or_notify_existing() -> Option<Self> {
            Some(Self)
        }

        pub fn start_wake_listener<F>(&self, _on_wake: F)
        where
            F: Fn() + Send + 'static,
        {
        }

        pub fn shutdown(&self) {}
    }
}

pub use platform::SingleInstanceGuard;
