"use client";
/**
 * THE PROJECTS DIALOG: every `learn` project (bin/learn.mjs) with its live
 * status — Open navigates this tab to a running project, Stop shuts its
 * server down. Stopped projects are listed for reference only; start them
 * again with `learn` in their folder. Same centered-modal language as the
 * Settings dialog (Esc, backdrop, and ✕ close). Viewed over the tailnet
 * (a non-loopback page), Open goes to each project's tailnet URL; a running
 * project that isn't published there can't be opened from here.
 */

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useBackdropDismiss } from "@/components/backdrop-dismiss";
import { timeAgo } from "@/components/sidebar";
import type { ProjectInfo } from "@/src/core";

const POLL_MS = 3000;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Where Open should go from the page we're on: loopback pages use the
 *  local URL, tailnet pages the tailnet URL (null → not reachable). */
function openUrl(project: ProjectInfo): string | null {
	const remote = typeof window !== "undefined" && !LOOPBACK_HOSTNAMES.has(window.location.hostname);
	return remote ? project.tailnetUrl : project.url;
}

export function ProjectsDialog({ onClose }: { onClose: () => void }) {
	const backdropDismiss = useBackdropDismiss(onClose);
	return createPortal(
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80" data-testid="projects-backdrop" {...backdropDismiss}>
			<ProjectsDialogBody onClose={onClose} />
		</div>,
		document.body,
	);
}

/** The dialog without the portal/backdrop (SSR-testable frame). */
export function ProjectsDialogBody({ onClose }: { onClose: () => void }) {
	const [projects, setProjects] = useState<ProjectInfo[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [confirmingStop, setConfirmingStop] = useState<string | null>(null);
	const [stopping, setStopping] = useState<Set<string>>(new Set());
	const [disconnected, setDisconnected] = useState(false);

	const refresh = useCallback(async () => {
		try {
			const res = await fetch("/api/projects", { cache: "no-store" });
			if (!res.ok) throw new Error(`status ${res.status}`);
			const body = (await res.json()) as { projects: ProjectInfo[] };
			setProjects(body.projects);
			setStopping((prev) => new Set([...prev].filter((p) => body.projects.some((x) => x.path === p && x.running))));
			setError(null);
		} catch {
			setError("Could not load projects.");
		}
	}, []);

	useEffect(() => {
		if (disconnected) return;
		void refresh();
		const timer = window.setInterval(() => void refresh(), POLL_MS);
		return () => window.clearInterval(timer);
	}, [refresh, disconnected]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			e.stopPropagation();
			if (confirmingStop) setConfirmingStop(null);
			else onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose, confirmingStop]);

	const stop = useCallback(
		async (project: ProjectInfo) => {
			setConfirmingStop(null);
			setStopping((prev) => new Set(prev).add(project.path));
			try {
				const res = await fetch("/api/projects", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "stop", path: project.path }),
				});
				if (!res.ok) {
					const detail = (await res.json().catch(() => ({}))) as { error?: string };
					setError(detail.error ?? `Stop failed (${res.status}).`);
				}
				if (project.current && res.ok) setDisconnected(true);
			} catch {
				setError("Stop failed.");
			}
			if (!project.current) window.setTimeout(() => void refresh(), 600);
		},
		[refresh],
	);

	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label="Projects"
			data-testid="projects-dialog"
			className="settings-dialog-pop flex max-h-[85vh] w-[720px] max-w-[90vw] flex-col overflow-hidden rounded-md border border-border bg-card shadow-xl"
			onClick={(e) => e.stopPropagation()}
		>
			<header className="flex h-15 shrink-0 items-center gap-3 border-b border-border px-5">
				<h2 className="font-title text-2xl tracking-tight">Projects</h2>
				<button
					type="button"
					aria-label="Close projects"
					data-testid="projects-close"
					className="ml-auto size-7 rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					onClick={onClose}
				>
					<svg viewBox="0 0 16 16" className="mx-auto size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5">
						<path d="M4 4l8 8M12 4l-8 8" />
					</svg>
				</button>
			</header>

			<div className="min-h-0 flex-1 overflow-y-auto p-2">
				{disconnected && (
					<p className="m-2 rounded-sm border border-border px-3 py-2 text-xs text-muted-foreground" data-testid="projects-disconnected">
						This project&apos;s server is shutting down. Run <code className="font-mono">learn</code> in its folder to start it again.
					</p>
				)}
				{error && !disconnected && (
					<p className="m-2 rounded-sm border border-error/40 px-3 py-2 text-xs text-error" data-testid="projects-error">
						{error}
					</p>
				)}
				{projects === null && !error && <p className="px-4 py-5 text-xs text-muted-foreground/70">Loading…</p>}
				{projects?.length === 0 && (
					<p className="px-4 py-5 text-xs text-muted-foreground/70" data-testid="projects-empty">
						No projects yet. Run <code className="font-mono">learn .</code> in any folder to start one.
					</p>
				)}
				{projects?.map((project) => {
					const isStopping = stopping.has(project.path) || (project.current && disconnected);
					const target = openUrl(project);
					const when = project.running ? project.startedAt : project.lastStoppedAt ?? project.startedAt;
					return (
						<div key={project.path} data-testid="project-row" className="flex items-center gap-3 rounded-md px-3 py-2.5 hover:bg-accent/50">
							<span
								aria-hidden
								className={`size-1.5 shrink-0 rounded-full ${project.running && !isStopping ? "bg-emerald-500" : "bg-muted-foreground/40"}`}
							/>
							<div className="min-w-0 flex-1">
								<div className="flex items-center gap-2">
									<span className="truncate text-sm">{project.name}</span>
									{project.current && (
										<span className="shrink-0 rounded-sm border border-border px-1.5 py-px text-[10px] uppercase tracking-wider text-muted-foreground" data-testid="project-current">
											This project
										</span>
									)}
								</div>
								<div className="truncate font-mono text-[11px] text-muted-foreground" title={project.path}>
									{project.path}
								</div>
								<div className="text-[11px] text-muted-foreground/80">
									{isStopping
										? "Stopping…"
										: project.running
											? `Running · port ${project.port}${when ? ` · started ${timeAgo(when)}` : ""}`
											: `Stopped${when ? ` · ${timeAgo(when)}` : ""}`}
								</div>
							</div>
							{project.running && !isStopping && confirmingStop !== project.path && (
								<div className="flex shrink-0 items-center gap-1">
									{!project.current && target && (
										<button
											type="button"
											data-testid="project-open"
											className="rounded-md px-2 py-1 text-xs uppercase tracking-wider text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
											onClick={() => window.location.assign(target)}
										>
											Open
										</button>
									)}
									{!project.current && !target && (
										<button
											type="button"
											disabled
											data-testid="project-open-unavailable"
											title="This project isn't published on the tailnet."
											className="cursor-not-allowed rounded-md px-2 py-1 text-xs uppercase tracking-wider text-muted-foreground/50"
										>
											Not on tailnet
										</button>
									)}
									<button
										type="button"
										data-testid="project-stop"
										className="rounded-md px-2 py-1 text-xs uppercase tracking-wider text-muted-foreground transition-colors hover:bg-accent hover:text-error"
										onClick={() => (project.current ? setConfirmingStop(project.path) : void stop(project))}
									>
										Stop
									</button>
								</div>
							)}
							{confirmingStop === project.path && (
								<div className="flex shrink-0 items-center gap-1" data-testid="project-stop-confirm">
									<span className="text-[11px] text-muted-foreground">This page will disconnect.</span>
									<button
										type="button"
										className="rounded-md px-2 py-1 text-xs uppercase tracking-wider text-error transition-colors hover:bg-accent"
										onClick={() => void stop(project)}
									>
										Stop anyway
									</button>
									<button
										type="button"
										className="rounded-md px-2 py-1 text-xs uppercase tracking-wider text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
										onClick={() => setConfirmingStop(null)}
									>
										Cancel
									</button>
								</div>
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
}
