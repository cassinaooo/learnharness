/** One `learn` project as the Projects dialog shows it (GET /api/projects).
 *  A project is a folder whose data lives in `<path>/.learnharness/`;
 *  `running` is probed live (owner PID alive + port answering), never
 *  trusted from the registry file alone. */
export interface ProjectInfo {
	/** Absolute folder path — the project's identity. */
	path: string;
	/** Folder basename, for display. */
	name: string;
	running: boolean;
	/** http://127.0.0.1:<port> while running, else null. */
	url: string | null;
	port: number | null;
	/** https://<magicdns>:<port> while running and published on the
	 *  tailnet (src/store/tailnet.ts), else null. */
	tailnetUrl: string | null;
	startedAt: string | null;
	lastStoppedAt: string | null;
	/** True for the project this server is serving. */
	current: boolean;
}
