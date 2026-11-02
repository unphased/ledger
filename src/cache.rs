use std::{env, path::PathBuf};

/// Shared disposable cache root for diagrams and delivered receipts.
pub fn dir() -> Result<PathBuf, String> {
    let root = match env::var_os("XDG_CACHE_HOME").filter(|path| !path.is_empty()) {
        Some(path) => PathBuf::from(path),
        None => {
            #[cfg(target_os = "windows")]
            let fallback = env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .ok_or("LOCALAPPDATA is not set")?;
            #[cfg(not(target_os = "windows"))]
            let fallback = env::var_os("HOME")
                .map(|home| PathBuf::from(home).join(".cache"))
                .ok_or("HOME is not set")?;
            fallback
        }
    }
    .join("agent-ledger");
    if root.is_absolute() {
        Ok(root)
    } else {
        env::current_dir()
            .map(|cwd| cwd.join(root))
            .map_err(|e| e.to_string())
    }
}
