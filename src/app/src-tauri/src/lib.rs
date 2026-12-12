use std::fs;
use std::path::PathBuf;

use tauri::{AppHandle, Manager};

// Media cache blob store: files under appData/cache/media/, one file per
// storage id (the JS side keys entries by mxc + variant and indexes
// metadata itself; see scripts/lib/media-cache.js). Filenames are the
// hex encoding of the storage id bytes, so no caller-supplied path can
// escape the cache directory.

fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("cache")
        .join("media");
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

fn file_for(dir: &PathBuf, key: &str) -> PathBuf {
    let mut name = String::with_capacity(key.len() * 2 + 4);
    for byte in key.as_bytes() {
        name.push_str(&format!("{:02x}", byte));
    }
    dir.join(format!("{name}.bin"))
}

#[cfg(unix)]
fn restrict_permissions(path: &PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_permissions(_path: &PathBuf) {}

#[tauri::command]
async fn media_cache_get(app: AppHandle, key: String) -> Result<Option<Vec<u8>>, String> {
    let path = file_for(&cache_dir(&app)?, &key);
    if !path.exists() {
        return Ok(None);
    }
    fs::read(&path).map(Some).map_err(|error| error.to_string())
}

#[tauri::command]
async fn media_cache_put(app: AppHandle, key: String, bytes: Vec<u8>) -> Result<usize, String> {
    let path = file_for(&cache_dir(&app)?, &key);
    let size = bytes.len();
    fs::write(&path, &bytes).map_err(|error| error.to_string())?;
    restrict_permissions(&path);
    Ok(size)
}

#[tauri::command]
async fn media_cache_delete(app: AppHandle, key: String) -> Result<bool, String> {
    let path = file_for(&cache_dir(&app)?, &key);
    if path.exists() {
        fs::remove_file(&path).map_err(|error| error.to_string())?;
        Ok(true)
    } else {
        Ok(false)
    }
}

#[tauri::command]
async fn media_cache_clear(app: AppHandle) -> Result<(), String> {
    let dir = cache_dir(&app)?;
    for entry in fs::read_dir(&dir).map_err(|error| error.to_string())? {
        let path = entry.map_err(|error| error.to_string())?.path();
        if path.is_file() {
            fs::remove_file(&path).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_websocket::init())
        .invoke_handler(tauri::generate_handler![
            media_cache_get,
            media_cache_put,
            media_cache_delete,
            media_cache_clear
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
