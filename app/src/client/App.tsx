import { useEffect, useRef, useState } from "react";
import type { User } from "../shared/types.ts";
import { APP_NAME, ActionButton, BrandMark, Link, Toasts, api, navigate, post, usePath, usePoll, toast } from "./lib.tsx";
import { JobDetail, MyPrints, NewPrint } from "./student.tsx";
import { Approvals, Filament, Printers, Queue, TechSettings, Usage } from "./tech.tsx";

type Config = { demo: boolean; email: boolean; telegram: boolean; ai: boolean };

export function App() {
	const [user, setUser] = useState<User | null | undefined>(undefined);
	const [config, setConfig] = useState<Config | null>(null);
	const path = usePath();

	const loadMe = () => api<{ user: User | null }>("/me").then((r) => setUser(r.user));
	useEffect(() => {
		void loadMe();
		void api<Config>("/config").then(setConfig);
	}, []);

	if (user === undefined || !config) return <div className="boot" />;
	if (!user) return (
		<>
			<Login config={config} onLogin={loadMe} />
			<Toasts />
		</>
	);
	if (!user.nameSet) return (
		<>
			<NameGate user={user} onDone={loadMe} />
			<Toasts />
		</>
	);

	return (
		<>
			<Nav user={user} path={path} onLogout={() => setUser(null)} onUserChange={loadMe} />
			<main>{route(path, user, config, loadMe)}</main>
			<Toasts />
		</>
	);
}

function route(path: string, user: User, config: Config, reloadUser: () => void) {
	const tech = user.role === "technician";
	const m = /^\/jobs\/([\w-]+)$/.exec(path);
	if (m) return <JobDetail id={m[1]!} user={user} />;
	if (path === "/new") return <NewPrint demo={config.demo} />;
	if (tech) {
		if (path === "/" || path === "/tech/approvals") return <Approvals />;
		if (path === "/tech/printers") return <Printers />;
		if (path === "/tech/queue") return <Queue />;
		if (path === "/tech/filament") return <Filament />;
		if (path === "/tech/usage") return <Usage />;
		if (path === "/settings") return <TechSettings user={user} config={config} onUserChange={reloadUser} />;
		if (path === "/prints") return <MyPrints user={user} demo={config.demo} />;
	} else if (path === "/" || path === "/prints") {
		return <MyPrints user={user} demo={config.demo} />;
	}
	return (
		<div className="page">
			<h1>Page not found</h1>
			<Link to="/">Go home</Link>
		</div>
	);
}

function initials(name: string): string {
	return name
		.trim()
		.split(/\s+/)
		.slice(0, 2)
		.map((w) => w[0]!.toUpperCase())
		.join("");
}

function NameEditor({ user, onDone }: { user: User; onDone: () => void }) {
	const [name, setName] = useState(user.name);
	const [busy, setBusy] = useState(false);
	const save = async () => {
		if (busy) return;
		if (!name.trim() || name.trim() === user.name) {
			onDone();
			return;
		}
		setBusy(true);
		try {
			await api("/me", { method: "PATCH", json: { name: name.trim() } });
			toast("Name updated.");
			onDone();
		} catch (e) {
			toast(e instanceof Error ? e.message : "Couldn't save your name.", "bad");
			setBusy(false);
		}
	};
	return (
		<form
			className="name-editor"
			onSubmit={(e) => {
				e.preventDefault();
				void save();
			}}
		>
			<input
				aria-label="Your name"
				value={name}
				maxLength={60}
				autoFocus
				disabled={busy}
				onChange={(e) => setName(e.target.value)}
				onBlur={() => void save()}
			/>
			<button className="btn btn-primary small" type="submit" disabled={busy}>
				Save
			</button>
		</form>
	);
}

function NameGate({ user, onDone }: { user: User; onDone: () => void }) {
	const [name, setName] = useState("");
	const [error, setError] = useState<string | null>(null);
	return (
		<div className="login">
			<div className="login-card card">
				<div className="brand big">
					<BrandMark size={28} />
					{APP_NAME}
				</div>
				<h2>What's your name?</h2>
				<p className="muted">
					We'll show it to the lab technician when you submit a print, and it appears at the top right. You're signed in as {user.email}.
				</p>
				<form
					onSubmit={async (e) => {
						e.preventDefault();
						setError(null);
						if (!name.trim()) {
							setError("Please type your name.");
							return;
						}
						try {
							await api("/me", { method: "PATCH", json: { name: name.trim() } });
							onDone();
						} catch (err) {
							setError(err instanceof Error ? err.message : "Couldn't save your name.");
						}
					}}
				>
					<label className="field">
						<span>Your name</span>
						<input value={name} required maxLength={60} autoFocus autoComplete="name" onChange={(e) => setName(e.target.value)} placeholder="e.g. Aisyah Tan" />
					</label>
					<button className="btn btn-primary wide" type="submit">
						Continue
					</button>
				</form>
				{error && <p className="error-box">{error}</p>}
			</div>
		</div>
	);
}

function Nav({ user, path, onLogout, onUserChange }: { user: User; path: string; onLogout: () => void; onUserChange: () => void }) {
	const tech = user.role === "technician";
	const pending = usePoll<{ jobs: unknown[] }>(tech ? "/jobs?scope=all&status=pending_approval" : null, 8000);
	const [editingName, setEditingName] = useState(false);
	const navRef = useRef<HTMLElement>(null);
	// On phones the tabs scroll sideways: keep the current one in view.
	useEffect(() => {
		navRef.current?.querySelector<HTMLElement>("a.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [path]);
	const items = tech
		? [
				{ to: "/tech/approvals", label: "Approvals", match: ["/", "/tech/approvals"], count: pending.data?.jobs.length },
				{ to: "/tech/printers", label: "Printers", match: ["/tech/printers"] },
				{ to: "/tech/queue", label: "Queue", match: ["/tech/queue"] },
				{ to: "/tech/filament", label: "Filament", match: ["/tech/filament"] },
				{ to: "/tech/usage", label: "Usage", match: ["/tech/usage"] },
				{ to: "/settings", label: "Settings", match: ["/settings"] },
			]
		: [
				{ to: "/", label: "My prints", match: ["/", "/prints"] },
				{ to: "/new", label: "New print", match: ["/new"] },
			];
	return (
		<header className="topbar">
			<div className="topbar-inner">
				<Link to="/" className="brand">
					<BrandMark />
					<span className="brand-name">{APP_NAME}</span>
				</Link>
				<nav aria-label="Main" ref={navRef}>
					{items.map((i) => (
						<Link key={i.to} to={i.to} className={i.match.includes(path) ? "active" : ""}>
							{i.label}
							{!!i.count && <span className="count">{i.count}</span>}
						</Link>
					))}
				</nav>
				<div className="who">
					{editingName ? (
						<NameEditor
							user={user}
							onDone={() => {
								setEditingName(false);
								onUserChange();
							}}
						/>
					) : (
						<button className="who-name" title="Edit your name" onClick={() => setEditingName(true)}>
							<span className="avatar" aria-hidden="true">{initials(user.name)}</span>
							<span className="who-text">
								<span className="who-full">{user.name}</span>
								<span className="who-role">{tech ? "Lab technician" : "Student"}</span>
							</span>
						</button>
					)}
					<ActionButton
						kind="ghost"
						onClick={async () => {
							await post("/auth/logout");
							navigate("/", true);
							onLogout();
						}}
					>
						Sign out
					</ActionButton>
				</div>
			</div>
		</header>
	);
}

function Login({ config, onLogin }: { config: Config; onLogin: () => void }) {
	const [email, setEmail] = useState("");
	const [sent, setSent] = useState(false);
	const [devLink, setDevLink] = useState<string | null>(null);
	const [showDemo, setShowDemo] = useState(true);
	const [error, setError] = useState<string | null>(new URLSearchParams(location.search).get("error") === "expired" ? "That sign-in link has expired or was already used. Get a new one." : null);

	const demo = (as: string) => async () => {
		await post("/auth/demo", { as });
		navigate("/", true);
		onLogin();
	};

	return (
		<div className="login">
			<div className="login-card card">
				<div className="brand big">
					<BrandMark size={28} />
					{APP_NAME}
				</div>
				<p className="muted">Submit 3D prints, see when it's your turn, and collect them when they're done.</p>
				{sent ? (
					<div className="sent">
						<h2>Check your email</h2>
						<p>We sent a sign-in link to {email}.</p>
						{devLink && (
							<p className="small">
								Email isn't set up on this demo, so here's the link: <a href={devLink}>sign in</a>
							</p>
						)}
						<button className="btn btn-ghost" onClick={() => setSent(false)}>
							Use a different email
						</button>
					</div>
				) : (
					<form
						onSubmit={async (e) => {
							e.preventDefault();
							setError(null);
							if (!/^[^@\s]+@(student\.monash\.edu|monash\.edu)$/.test(email.trim().toLowerCase())) {
								setError("Sign in with your @student.monash.edu or @monash.edu email address.");
								return;
							}
							try {
								const r = await post<{ devLink?: string }>("/auth/request", { email });
								setDevLink(r.devLink ?? null);
								setSent(true);
							} catch (err) {
								setError(err instanceof Error ? err.message : "Couldn't send the link.");
							}
						}}
					>
						<label className="field">
							<span>Email</span>
							<input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@student.monash.edu" />
						</label>
						<button className="btn btn-primary wide" type="submit">
							Email me a sign-in link
						</button>
					</form>
				)}
				{error && <p className="error-box">{error}</p>}
				{config.demo && showDemo && (
					<div className="demo-box">
						<p className="small">
							<b>Trying the demo?</b> Sign in as a sample user. The printers here are simulated and run 60× faster.
						</p>
						<div className="demo-choices">
							<ActionButton onClick={demo("student")}>Student</ActionButton>
							<ActionButton onClick={demo("technician")}>Lab technician</ActionButton>
						</div>
						<ActionButton kind="ghost" onClick={demo("student2")}>
							Or sign in as a second student
						</ActionButton>
					</div>
				)}
			</div>
			{config.demo && (
				<button
					className="demo-fab"
					title={showDemo ? "Hide the demo choices" : "Show the demo choices"}
					onClick={() => setShowDemo((v) => !v)}
				>
					Demo
				</button>
			)}
		</div>
	);
}
