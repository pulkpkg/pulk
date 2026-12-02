use std::env;
use std::fs;
use std::process;

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut input = None;
    let mut output = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--input" => {
                i += 1;
                input = args.get(i).cloned();
            }
            "--output" => {
                i += 1;
                output = args.get(i).cloned();
            }
            _ => {}
        }
        i += 1;
    }
    let (Some(in_path), Some(out_path)) = (input, output) else {
        eprintln!("Usage: pulk-carrier-pack --input <raw.node> --output <payload.nc>");
        process::exit(1);
    };
    let raw = fs::read(&in_path).unwrap_or_else(|e| {
        eprintln!("failed to read {in_path}: {e}");
        process::exit(1);
    });
    let packed = pulk_carrier_pack::pack(&raw).unwrap_or_else(|e| {
        eprintln!("failed to pack {in_path}: {e}");
        process::exit(1);
    });
    if let Some(parent) = std::path::Path::new(&out_path).parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::write(&out_path, &packed).unwrap_or_else(|e| {
        eprintln!("failed to write {out_path}: {e}");
        process::exit(1);
    });
    println!("packed {in_path} -> {out_path} ({} -> {} bytes)", raw.len(), packed.len());
}
