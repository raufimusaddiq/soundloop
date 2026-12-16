// protocol_test.rs — Cargo-free protocol test driver for clap-host over pipes.
use std::io::{Read, Write};
use std::process::{Command, Stdio};

fn append(buf: &mut Vec<u8>, s: &[u8]) {
    buf.extend_from_slice(s);
}

fn append_json_escaped(buf: &mut Vec<u8>, s: &str) {
    for &b in s.as_bytes() {
        if b == b'\\' || b == b'"' {
            buf.push(b'\\');
        }
        buf.push(b);
    }
}

fn append_u32(buf: &mut Vec<u8>, v: u32) {
    buf.extend_from_slice(&v.to_le_bytes());
}

fn mem_has(hay: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    hay.windows(needle.len()).any(|w| w == needle)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        eprintln!(
            "usage: {} <clap-host> [badinit.clap] [badversion.clap] [testsynth.clap] [testgain.clap]",
            args.first().map(|s| s.as_str()).unwrap_or("protocol-test")
        );
        std::process::exit(2);
    }
    let mut input: Vec<u8> = Vec::new();
    let bad: [&[u8]; 5] = [
        b"{\"op\":\"ping\"\n",
        b"[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[\n",
        b"{\"op\":\"ping\"} trailing\n",
        b"{\"op\":\"x\",\"n\":1e999}\n",
        b"{\"op\":\"x\",\"n\":1234567890123456789012345678901234567890123456789012345678901234567890}\n",
    ];
    for b in bad {
        append(&mut input, b);
        append(&mut input, b"{\"op\":\"ping\"}\n");
    }
    append(&mut input, b"{\"op\":\"x\",\"s\":\"\xff\xfe\"}\n");
    append(&mut input, b"{\"op\":\"ping\"}\n");
    if args.len() >= 3 {
        append(&mut input, b"{\"op\":\"init\",\"path\":\"");
        append_json_escaped(&mut input, &args[2]);
        append(&mut input, b"\",\"plugin\":\"soundloop.badinit\"}\n{\"op\":\"ping\"}\n");
    }
    if args.len() >= 4 {
        append(&mut input, b"{\"op\":\"init\",\"path\":\"");
        append_json_escaped(&mut input, &args[3]);
        append(&mut input, b"\",\"plugin\":\"soundloop.badversion\"}\n{\"op\":\"ping\"}\n");
    }
    if args.len() >= 5 {
        append(&mut input, b"{\"op\":\"init\",\"path\":\"");
        append_json_escaped(&mut input, &args[4]);
        append(&mut input, b"\",\"plugin\":\"soundloop.testsynth\"}\n");
        append(&mut input, b"{\"op\":\"ping\"}\n");
        append(&mut input, b"{\"op\":\"activate\",\"sampleRate\":48000,\"maxFrames\":64}\n");
        append(&mut input, b"{\"op\":\"list_presets\"}\n");
        append(&mut input, b"{\"op\":\"load_preset\",\"kind\":1,\"loadKey\":\"bright-lead\"}\n");
        append(
            &mut input,
            concat!(
                "{\"op\":\"process\",\"frames\":4,",
                "\"transport\":{\"bpm\":140,\"songPosBeats\":8.5,\"songPosSeconds\":3.642857142857,",
                "\"barStartBeats\":8,\"barNumber\":2,\"tsigNum\":4,\"tsigDenom\":4,\"playing\":true},",
                "\"events\":[{\"offset\":0,\"pitch\":60,\"velocity\":100,\"durationFrames\":2},",
                "{\"offset\":1,\"cc\":64,\"value\":127},",
                "{\"offset\":2,\"type\":\"pitch_bend\",\"pitchBend\":12},",
                "{\"offset\":0,\"noteExpr\":\"tuning\",\"pitch\":60,\"value\":-0.5},",
                "{\"offset\":1,\"noteExpr\":\"pan\",\"pitch\":60,\"value\":0.25},",
                "{\"offset\":2,\"noteExpr\":\"pressure\",\"pitch\":60,\"value\":0.7}],",
                "\"params\":[],\"paramEvents\":[]}\n"
            ).as_bytes(),
        );
        append_u32(&mut input, 32);
        for _ in 0..32 {
            input.push(0);
        }
        append(&mut input, b"{\"op\":\"save_state\"}\n");
        append(&mut input, b"{\"op\":\"deactivate\"}\n");
        append(&mut input, b"{\"op\":\"ping\"}\n");
    }
    if args.len() >= 6 {
        append(&mut input, b"{\"op\":\"init\",\"path\":\"");
        append_json_escaped(&mut input, &args[5]);
        append(&mut input, b"\",\"plugin\":\"soundloop.testgain\"}\n");
        append(&mut input, b"{\"op\":\"list_presets\"}\n");
        append(&mut input, b"{\"op\":\"ping\"}\n");
    }
    if args.len() >= 7 {
        append(&mut input, b"{\"op\":\"init\",\"path\":\"");
        append_json_escaped(&mut input, &args[6]);
        append(&mut input, b"\",\"plugin\":\"soundloop.testmulti\"}\n");
        append(&mut input, b"{\"op\":\"activate\",\"sampleRate\":48000,\"maxFrames\":64}\n");
        append(
            &mut input,
            b"{\"op\":\"process\",\"frames\":4,\"sc\":1,\"outBuses\":3,\"events\":[],\"params\":[],\"paramEvents\":[]}\n",
        );
        append_u32(&mut input, 64);
        for _ in 0..64 {
            input.push(1);
        }
        append(
            &mut input,
            b"{\"op\":\"process\",\"frames\":4,\"outBuses\":4,\"events\":[],\"params\":[],\"paramEvents\":[]}\n",
        );
        append_u32(&mut input, 32);
        for _ in 0..32 {
            input.push(1);
        }
        append(&mut input, b"{\"op\":\"deactivate\"}\n");
        append(&mut input, b"{\"op\":\"ping\"}\n");
    }
    append(&mut input, b"{\"op\":\"quit\"}\n");

    let mut child = match Command::new(&args[1])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            eprintln!("spawn failed: {}", e);
            std::process::exit(2);
        }
    };
    let mut stdin = child.stdin.take().expect("child stdin");
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&input);
    });
    let mut out: Vec<u8> = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let _ = stdout.read_to_end(&mut out);
    }
    let status = child.wait();
    let _ = writer.join();
    let ok = status.as_ref().map(|s| s.success()).unwrap_or(false);
    let status_code = status.as_ref().ok().and_then(|s| s.code()).unwrap_or(1);

    let mut bad_replies = 0i32;
    let mut pongs = 0i32;
    let mut load_failed = 0i32;
    let mut supported_true = 0i32;
    let mut supported_false = 0i32;
    let mut bright = 0i32;
    let multi_buses = mem_has(&out, b"\"audioOutBuses\":{\"count\":3")
        && mem_has(&out, b"\"hasSidechain\":true");
    let multi_bad_bus = mem_has(&out, b"invalid audio bus request");
    for line in out.split(|&b| b == b'\n') {
        if mem_has(line, b"\"code\":\"BAD_REQUEST\"") { bad_replies += 1; }
        if mem_has(line, b"\"pong\":true") { pongs += 1; }
        if mem_has(line, b"\"code\":\"LOAD_FAILED\"") { load_failed += 1; }
        if mem_has(line, b"\"supported\":true") { supported_true += 1; }
        if mem_has(line, b"\"supported\":false") { supported_false += 1; }
        if mem_has(line, b"bright-lead") { bright += 1; }
    }
    let expect_pings = 6
        + if args.len() >= 3 { 1 } else { 0 }
        + if args.len() >= 4 { 1 } else { 0 }
        + if args.len() >= 5 { 2 } else { 0 }
        + if args.len() >= 6 { 1 } else { 0 }
        + if args.len() >= 7 { 1 } else { 0 };
    let expect_load_failed = if args.len() >= 3 { 1 } else { 0 } + if args.len() >= 4 { 1 } else { 0 };
    let expect_failed = 6;
    if !ok || bad_replies < 6 || pongs < expect_pings || load_failed < expect_load_failed {
        eprintln!(
            "protocol test failed: status={} bad={} pongs={}/{} load_failed={}/{}\n{}",
            status_code, bad_replies, pongs, expect_pings, load_failed, expect_load_failed,
            String::from_utf8_lossy(&out)
        );
        std::process::exit(1);
    }
    if bad_replies < expect_failed {
        eprintln!("protocol test: expected {} BAD_REQUEST, got {}", expect_failed, bad_replies);
        std::process::exit(1);
    }
    if args.len() >= 5 && (supported_true < 1 || bright < 1) {
        eprintln!(
            "protocol test: preset discovery/load missing (supported_true={} bright={})\n{}",
            supported_true, bright, String::from_utf8_lossy(&out)
        );
        std::process::exit(1);
    }
    if args.len() >= 6 && supported_false < 1 {
        eprintln!(
            "protocol test: expected supported:false for testgain (got {})\n{}",
            supported_false, String::from_utf8_lossy(&out)
        );
        std::process::exit(1);
    }
    if args.len() >= 7 && (!multi_buses || !multi_bad_bus) {
        eprintln!(
            "protocol test: testmulti bus layout/validation missing (buses={} bad_bus={})\n{}",
            multi_buses as i32, multi_bad_bus as i32, String::from_utf8_lossy(&out)
        );
        std::process::exit(1);
    }
    println!(
        "protocol-test ok (pongs={} bad_request={} load_failed={} supported={}/{} bright={})",
        pongs, bad_replies, load_failed, supported_true, supported_false, bright
    );
}
