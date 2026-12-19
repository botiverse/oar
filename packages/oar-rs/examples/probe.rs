use oar::{ProbeOptions, catalog, probe_installation};

#[tokio::main]
async fn main() {
    for id in &catalog().defaults {
        let result = probe_installation(id, &ProbeOptions::default()).await;
        match result {
            Ok(snapshot) => println!("{id}: {}", serde_json::to_string(&snapshot).unwrap()),
            Err(e) => eprintln!("{id}: {e}"),
        }
    }
}
