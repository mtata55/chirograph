//! `chirograph`: Chirograph's one compiled helper (D-052). Needs nothing installed: no Python, jq or git.
//!
//!   chirograph hook --driver <name>    an agent's hook: native payload on stdin (port of chirograph-hook)
//!   chirograph open <file>             show a file in Chirograph's viewer beside the calling session
//!   chirograph run <command>           type a command into a terminal beside the session, unsent
//!   chirograph browse <url>            open a web page in Chrome docked beside Chirograph
//!   chirograph statusline [--driver antigravity] [--then cmd]  an agent's status line: records context use, prints it;
//!                                      for Antigravity also reports a permission prompt and Esc (D-054)
//!   chirograph install [--check|--write]  write every agent's hook configuration from its driver
//!   chirograph summarise <id> | --all | --list   turn summaries and group suggestions (D-049, D-058)
//!   chirograph ooda [--since 2h] | --trust <check>  the facts behind /ooda (D-058)
//!
//! Every subcommand that an agent calls must never fail the agent: it exits 0 whatever happens.

mod hook;
mod install;
mod ooda;
mod paths;
mod py;
mod request;
mod statusline;
mod summarise;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // A panic must never surface in an agent's session: no message, exit 0 (as the Python hook's bare except).
    std::panic::set_hook(Box::new(|_| {}));
    let code = match args.first().map(String::as_str) {
        Some("hook") => { let _ = std::panic::catch_unwind(|| hook::run(&args[1..])); 0 }
        Some("statusline") => std::panic::catch_unwind(|| statusline::run(&args[1..])).unwrap_or(0),
        Some("open") => request::open(&args[1..]),
        Some("run") => request::run(&args[1..]),
        Some("browse") => request::browse(&args[1..]),
        Some("install") => install::run(&args[1..]),
        Some("ooda") => ooda::run(&args[1..]),
        Some("summarise") => std::panic::catch_unwind(|| summarise::run(&args[1..])).unwrap_or(0),
        _ => {
            eprintln!("usage: chirograph hook --driver <name> | open <file> | run <command> | browse <url> | statusline [--driver antigravity] [--then <command>] | install [--check | --write] | summarise <session_id> | --all | --list | ooda [--since 2h|3d|ISO] [--no-mark] | ooda --trust <check>");
            2
        }
    };
    std::process::exit(code);
}
