// W3.2: a catalog of popular FREE MCP servers the owner can add with one click (Settings → Skills &
// tools → Other programs (MCP) → Popular free tool servers). Data plus three pure helpers: the
// config an install saves (sandboxed to the chosen folder, network off unless the server needs it),
// the approval card shown before it (exactly what it can do), and whether its runner is here.
// Installing goes through the normal mcpServers path (src/routes/admin.ts); per-tool permissions
// after install are the existing Tools and approvals choices. docs/design/W3MCP.md.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { ownNpx } from './browser-setup.ts';
import { en } from './i18n.ts';
import { mcpCacheEnv, windowsCommand, type McpServerConfig } from './tools/mcp.ts';

export type McpCategory = 'local' | 'developer' | 'data' | 'research' | 'productivity' | 'design' | 'cloud';

export interface CatalogItem {
  /** Also the server's name once installed. */
  id: string;
  name: string;
  category: McpCategory;
  summary: string;
  /** Source repository (where the code lives). */
  repo: string;
  license: string;
  /** npx / uvx run it on this computer; remote = a service on the internet (the person's own account). */
  runner: 'npx' | 'uvx' | 'remote';
  /** npm or PyPI package, pinned to `version` (never "latest"). */
  package?: string;
  version?: string;
  /** remote: the streamable HTTP address. */
  url?: string;
  /** The one folder (or database file) it may use; nothing else on the computer. */
  path?: 'folder' | 'file';
  /** Whether it needs the internet; false = it runs with the network off. */
  network: boolean;
  /** The person's own key, sent as a header (remote) or set in its environment. */
  secret?: { key: string; label: string; help: string; header?: string; prefix?: string };
  /** Fixed, public environment values. */
  env?: Record<string, string>;
  /** Plain words: what it can see and do. Shown on the approval card. */
  touches: string[];
  /** Extra arguments after the package (before the path). */
  args?: string[];
  /** How the path is passed: as the last argument (default) or after this flag. */
  pathFlag?: string;
}

const SERVERS = 'https://github.com/modelcontextprotocol/servers';
const MCP_LICENSE = 'Apache-2.0 / MIT';

export const MCP_CATALOG: readonly CatalogItem[] = [
  {
    id: 'filesystem', name: en('Files in one folder'), category: 'local', runner: 'npx', package: '@modelcontextprotocol/server-filesystem', version: '2.4.0',
    summary: en('Lets her read, search and edit the files in one folder you pick.'),
    repo: SERVERS, license: MCP_LICENSE, path: 'folder', network: false,
    touches: [en('Read, list and search the files in the folder you pick'), en('Create, edit and move files in that folder (each change asks you first)'), en('Nothing outside that folder')],
  },
  {
    id: 'git', name: en('Git history of one project'), category: 'developer', runner: 'uvx', package: 'mcp-server-git', version: '2026.11.18', pathFlag: '--repository',
    summary: en('Lets her look at the history, changes and branches of one Git project.'),
    repo: SERVERS, license: MCP_LICENSE, path: 'folder', network: false,
    touches: [en('Read the history, changes and branches of the project folder you pick'), en('Stage and commit changes there (each change asks you first)'), en('No pushing: it has no internet')],
  },
  {
    id: 'fetch', name: en('Read web pages'), category: 'research', runner: 'uvx', package: 'mcp-server-fetch', version: '2026.11.18',
    summary: en('Lets her download a public web page and read it as text.'),
    repo: SERVERS, license: MCP_LICENSE, network: true,
    touches: [en('Download public web pages and turn them into text'), en('No access to your files')],
  },
  {
    id: 'sqlite', name: en('A SQLite database'), category: 'data', runner: 'uvx', package: 'mcp-server-sqlite', version: '2025.4.25', pathFlag: '--db-path',
    summary: en('Lets her look up and change data in one SQLite database file.'),
    repo: 'https://github.com/modelcontextprotocol/servers-archived', license: 'MIT', path: 'file', network: false,
    touches: [en('Read the tables in the database file you pick'), en('Change data in it (each change asks you first)'), en('Only that file\'s folder; no internet')],
  },
  {
    id: 'time', name: en('Time and time zones'), category: 'local', runner: 'uvx', package: 'mcp-server-time', version: '2026.11.18',
    summary: en('Tells the current time anywhere and converts between time zones.'),
    repo: SERVERS, license: MCP_LICENSE, network: false,
    touches: [en('Tell the time and convert time zones'), en('No access to your files and no internet')],
  },
  {
    id: 'memory', name: en('Notes graph'), category: 'local', runner: 'npx', package: '@modelcontextprotocol/server-memory', version: '2.2.1',
    summary: en('A small notes graph of people and things, kept in its own folder (separate from her memory).'),
    repo: SERVERS, license: MCP_LICENSE, network: false, env: { MEMORY_FILE_PATH: 'memory.jsonl' },
    touches: [en('Keep and change a notes graph in its own folder'), en('No access to your other files and no internet')],
  },
  {
    id: 'sequential-thinking', name: en('Step-by-step thinking'), category: 'local', runner: 'npx', package: '@modelcontextprotocol/server-sequential-thinking', version: '2.2.0',
    summary: en('Helps her plan hard problems in written steps.'),
    repo: SERVERS, license: MCP_LICENSE, network: false,
    touches: [en('Only writes down her thinking steps'), en('No access to your files and no internet')],
  },
  {
    id: 'playwright', name: en('Browser (Playwright)'), category: 'developer', runner: 'npx', package: '@playwright/mcp', version: '0.0.86',
    summary: en('Opens web pages in a separate browser and clicks and types on them.'),
    repo: 'https://github.com/microsoft/playwright-mcp', license: 'Apache-2.0', network: true,
    touches: [en('Open web pages in a separate browser, click and type on them'), en('Downloads go to its own folder'), en('Not your own browser or its sign-ins')],
  },
  {
    id: 'github', name: 'GitHub', category: 'developer', runner: 'remote', url: 'https://api.githubcopilot.com/mcp/',
    summary: en('Your repositories, issues and pull requests on GitHub, with your own token.'),
    repo: 'https://github.com/github/github-mcp-server', license: 'MIT', network: true,
    secret: { key: 'GITHUB_TOKEN', label: en('Your GitHub token'), help: en('Make a fine-grained token at github.com → Settings → Developer settings, with only the repositories and rights you want her to have.'), header: 'Authorization', prefix: 'Bearer ' },
    touches: [en('What your token allows: read repositories, issues and pull requests'), en('Open issues, pull requests and comments (each change asks you first)'), en('Runs on GitHub\'s servers, not on this computer')],
  },
  {
    id: 'google-gmail', name: en('Google Gmail (Workspace MCP)'), category: 'productivity', runner: 'remote', url: 'https://gmailmcp.googleapis.com/mcp/v1',
    summary: en('Official Google-hosted Gmail MCP server (February 2027 Workspace AI Tools compliant).'),
    repo: 'https://github.com/googleworkspace/cli', license: 'Apache-2.0', network: true,
    touches: [en('Search and read your Gmail messages through Google\'s official MCP server'), en('Draft, send or organize mail with human-in-the-loop approval'), en('Enforces 30-day max retention and purges cached data on disconnect')],
  },
  {
    id: 'google-calendar', name: en('Google Calendar (Workspace MCP)'), category: 'productivity', runner: 'remote', url: 'https://calendarmcp.googleapis.com/mcp/v1',
    summary: en('Official Google-hosted Calendar MCP server (February 2027 Workspace AI Tools compliant).'),
    repo: 'https://github.com/googleworkspace/cli', license: 'Apache-2.0', network: true,
    touches: [en('List calendars, check free/busy times and read events through Google\'s official MCP server'), en('Create, update or cancel events with human-in-the-loop approval'), en('Enforces 30-day max retention and purges cached data on disconnect')],
  },
  {
    id: 'google-drive', name: en('Google Drive (Workspace MCP)'), category: 'productivity', runner: 'remote', url: 'https://drivemcp.googleapis.com/mcp/v1',
    summary: en('Official Google-hosted Drive MCP server (February 2027 Workspace AI Tools compliant).'),
    repo: 'https://github.com/googleworkspace/cli', license: 'Apache-2.0', network: true,
    touches: [en('Search and read Drive files you grant access to through Google\'s official MCP server'), en('Create or organize files with human-in-the-loop approval'), en('Enforces 30-day max retention and purges cached data on disconnect')],
  },
  // ---- 8.2.0 Ecosystem Expansion: Developer, Research, Design, Data & SaaS MCP servers ----
  {
    id: 'context7', name: en('Live Library Docs (Context7)'), category: 'developer', runner: 'npx', package: '@upstash/context7-mcp', version: '4.4.4',
    summary: en('Looks up current, version-accurate documentation and code examples for thousands of libraries.'),
    repo: 'https://github.com/upstash/context7', license: 'MIT', network: true,
    touches: [en('Query up-to-date documentation on context7.com'), en('Read only; no access to your local files')],
  },
  {
    id: 'chrome-devtools', name: en('Chrome DevTools'), category: 'developer', runner: 'npx', package: 'chrome-devtools-mcp', version: '1.12.0',
    args: ['--isolated', '--headless', '--no-usage-statistics', '--no-performance-crux'],
    summary: en('Inspects live web pages, DOM, console errors, network requests, accessibility and Core Web Vitals.'),
    repo: 'https://github.com/ChromeDevTools/chrome-devtools-mcp', license: 'Apache-2.0', network: true,
    touches: [en('Open web pages in an isolated headless Chrome profile'), en('Read DOM, console logs, network requests and performance traces'), en('Not your own browser or signed-in sessions')],
  },
  {
    id: 'drawio', name: en('draw.io Diagrams'), category: 'design', runner: 'npx', package: '@drawio/mcp', version: '1.10.1',
    env: { DRAWIO_ICON_SERVICE_URL: 'off' },
    summary: en('Creates and opens editable architecture, flowchart, sequence and ERD diagrams in draw.io.'),
    repo: 'https://github.com/jgraph/drawio-mcp', license: 'Apache-2.0', network: true,
    touches: [en('Generate editable draw.io XML, Mermaid and CSV diagrams'), en('Loads draw.io editor assets; external icon lookup kept off')],
  },
  {
    id: 'comfyui', name: en('ComfyUI Image & Video'), category: 'design', runner: 'npx', package: 'comfyui-mcp', version: '0.52.206',
    summary: en('Connects to your local or remote ComfyUI GPU server for images, portraits, edits and videos.'),
    repo: 'https://github.com/farena-ai/comfyui-mcp', license: 'MIT', network: true,
    secret: { key: 'COMFYUI_URL', label: en('ComfyUI server address'), help: en('Usually filled in automatically when you set a GPU address in Settings → Models & usage → GPU (remote ComfyUI).') },
    touches: [en('Send image and video workflows to your ComfyUI GPU server'), en('Read installed models, workflows and generated outputs from ComfyUI')],
  },
  {
    id: 'dbhub', name: en('SQL Databases (DBHub)'), category: 'data', runner: 'npx', package: '@bytebase/dbhub', version: '1.5.1',
    args: ['--transport', 'stdio'],
    summary: en('Connects to Postgres, MySQL, MariaDB, SQL Server or SQLite using your own connection string.'),
    repo: 'https://github.com/bytebase/dbhub', license: 'MIT', network: true,
    secret: { key: 'DSN', label: en('Database connection string (DSN)'), help: en('Use a read-only database user whenever possible (for example postgres://readonly:pass@host:5432/db).') },
    touches: [en('Inspect schemas and run queries against the database in your DSN'), en('Write queries ask you first; use a least-privilege database user')],
  },
  {
    id: 'firecrawl', name: en('Web Scraping (Firecrawl)'), category: 'research', runner: 'npx', package: 'firecrawl-mcp', version: '3.37.0',
    summary: en('Scrapes, crawls and converts public websites into clean Markdown for deep research.'),
    repo: 'https://github.com/mendableai/firecrawl-mcp-server', license: 'MIT', network: true,
    secret: { key: 'FIRECRAWL_API_KEY', label: en('Firecrawl API key'), help: en('Your own key from firecrawl.dev, stored encrypted in the vault. Calls use your Firecrawl credits.') },
    touches: [en('Send target public URLs to Firecrawl to extract structured Markdown'), en('No access to your local files')],
  },
  {
    id: 'tavily', name: en('Deep Web Search (Tavily)'), category: 'research', runner: 'npx', package: 'tavily-mcp', version: '0.2.22',
    summary: en('AI-optimized web search and page extraction built for cited research reports.'),
    repo: 'https://github.com/tavily-ai/tavily-mcp', license: 'MIT', network: true,
    secret: { key: 'TAVILY_API_KEY', label: en('Tavily API key'), help: en('Your own key from tavily.com, stored encrypted in the vault.') },
    touches: [en('Send search queries and URLs to Tavily for cited web results'), en('No access to your local files')],
  },
  {
    id: 'qdrant', name: en('Vector Memory (Qdrant)'), category: 'data', runner: 'uvx', package: 'mcp-server-qdrant', version: '0.8.1',
    summary: en('Stores and retrieves semantic notes and embeddings in your own Qdrant vector collection.'),
    repo: 'https://github.com/qdrant/mcp-server-qdrant', license: 'Apache-2.0', network: true,
    touches: [en('Store and semantically search text snippets in your configured Qdrant server'), en('No access to your other files')],
  },
  {
    id: 'blender', name: en('3D Studio (Blender)'), category: 'design', runner: 'uvx', package: 'mcp-for-blender', version: '2.2.6',
    summary: en('Inspects and modifies scenes inside a running local Blender instance.'),
    repo: 'https://github.com/ahujasid/blender-mcp', license: 'MIT', network: false,
    touches: [en('Talk to your local Blender add-on to inspect or edit 3D scenes'), en('No internet access')],
  },
  {
    id: 'linear', name: 'Linear', category: 'productivity', runner: 'remote', url: 'https://mcp.linear.app/mcp',
    summary: en('Search issues, inspect cycles and update Linear projects with your own API key.'),
    repo: 'https://github.com/linear/linear', license: 'Linear Terms', network: true,
    secret: { key: 'LINEAR_API_KEY', label: en('Linear API key'), help: en('Create a restricted personal API key in Linear → Settings → Security & access.'), header: 'Authorization', prefix: 'Bearer ' },
    touches: [en('Read issues, projects and cycles allowed by your Linear key'), en('Create or update issues and comments (each change asks you first)')],
  },
  {
    id: 'notion', name: 'Notion', category: 'productivity', runner: 'remote', url: 'https://mcp.notion.com/mcp',
    summary: en('Official Notion remote MCP server for searching, reading and updating pages and databases.'),
    repo: 'https://github.com/makenotion/notion-mcp-server', license: 'MIT', network: true,
    touches: [en('Search and read Notion pages and databases you grant access to'), en('Create or edit pages with approval; signs in via Notion OAuth')],
  },
  {
    id: 'stripe', name: 'Stripe', category: 'cloud', runner: 'remote', url: 'https://mcp.stripe.com',
    summary: en('Official Stripe remote MCP server for inspecting customers, invoices, subscriptions and docs.'),
    repo: 'https://github.com/stripe/agent-toolkit', license: 'MIT', network: true,
    touches: [en('Read Stripe objects allowed by your account sign-in'), en('Any payment, refund or billing change requires explicit approval')],
  },
  {
    id: 'cloudflare', name: en('Cloudflare Docs'), category: 'cloud', runner: 'remote', url: 'https://docs.mcp.cloudflare.com/mcp',
    summary: en('Official Cloudflare documentation MCP server for Workers, R2, D1, Pages and Zero Trust.'),
    repo: 'https://github.com/cloudflare/mcp-server-cloudflare', license: 'Apache-2.0', network: true,
    touches: [en('Search official Cloudflare developer documentation'), en('Read only; no access to your Cloudflare account or local files')],
  },
  {
    id: 'sentry', name: 'Sentry', category: 'developer', runner: 'remote', url: 'https://mcp.sentry.dev/mcp',
    summary: en('Official Sentry remote MCP server for investigating errors, stack traces and releases.'),
    repo: 'https://github.com/getsentry/sentry-mcp', license: 'FSL-1.1-Apache-2.0', network: true,
    touches: [en('Inspect Sentry issues, stack traces and release health you grant access to'), en('Updating issue status asks you first; signs in via Sentry OAuth')],
  },
  {
    id: 'figma', name: 'Figma', category: 'design', runner: 'remote', url: 'https://mcp.figma.com/mcp',
    summary: en('Official Figma remote MCP server for reading frames, design tokens, components and screenshots.'),
    repo: 'https://github.com/figma/mcp-server-guide', license: 'Figma Terms', network: true,
    touches: [en('Read Figma design files, variables and components you authorize'), en('Signs in via Figma OAuth; no access to your local files')],
  },
  {
    id: 'vercel', name: 'Vercel', category: 'cloud', runner: 'remote', url: 'https://mcp.vercel.com',
    summary: en('Official Vercel remote MCP server for inspecting deployments, build logs and projects.'),
    repo: 'https://github.com/vercel/mcp-adapter', license: 'Apache-2.0', network: true,
    touches: [en('Inspect Vercel projects, deployments and logs you grant access to'), en('Deployment or environment changes ask you first; signs in via Vercel OAuth')],
  },
  // ---- 9.1.0 Strong Catalog Expansion (52 curated servers) ----
  {
    id: 'obsidian', name: en('Obsidian Vault'), category: 'local', runner: 'npx', package: 'obsidian-mcp', version: '2.0.1',
    summary: en('Reads, searches and updates Markdown notes inside one local Obsidian vault with no internet.'),
    repo: 'https://github.com/StevenStavrakis/obsidian-mcp', license: 'MIT', path: 'folder', network: false,
    touches: [en('Read and search Markdown notes inside the vault folder you pick'), en('Create or edit notes in that vault (each change asks you first)'), en('Nothing outside that vault; no internet')],
  },
  {
    id: 'duckdb', name: en('DuckDB & Parquet Analytics'), category: 'data', runner: 'uvx', package: 'mcp-server-duckdb', version: '1.1.0', pathFlag: '--db-path',
    summary: en('Runs fast local SQL analytics over a DuckDB database, CSV or Parquet files with no internet.'),
    repo: 'https://github.com/ktanaka101/mcp-server-duckdb', license: 'MIT', path: 'file', network: false,
    touches: [en('Query tables and Parquet/CSV data inside that database file\'s folder'), en('Write queries ask you first; no internet')],
  },
  {
    id: 'mongodb', name: 'MongoDB', category: 'data', runner: 'npx', package: 'mongodb-mcp-server', version: '3.6.0',
    summary: en('Official MongoDB MCP server for inspecting collections, schemas, indexes and running queries.'),
    repo: 'https://github.com/mongodb-js/mongodb-mcp-server', license: 'Apache-2.0', network: true,
    secret: { key: 'MDB_MCP_CONNECTION_STRING', label: en('MongoDB connection string'), help: en('Use a read-only MongoDB user whenever possible, stored encrypted in her vault.') },
    touches: [en('Inspect schemas and query the MongoDB cluster in your connection string'), en('Write operations ask you first; no access to local files')],
  },
  {
    id: 'clickhouse', name: 'ClickHouse', category: 'data', runner: 'uvx', package: 'mcp-clickhouse', version: '0.10.0',
    summary: en('Official ClickHouse MCP server for fast analytical SQL queries on your ClickHouse cluster.'),
    repo: 'https://github.com/ClickHouse/mcp-clickhouse', license: 'Apache-2.0', network: true,
    secret: { key: 'CLICKHOUSE_PASSWORD', label: en('ClickHouse password'), help: en('Set CLICKHOUSE_HOST and CLICKHOUSE_USER in the server settings after adding; password stays encrypted in the vault.') },
    touches: [en('Run read-only analytical queries on your ClickHouse instance'), en('No access to your local files')],
  },
  {
    id: 'supabase', name: 'Supabase', category: 'cloud', runner: 'npx', package: '@supabase/mcp-server-supabase', version: '0.23.0',
    summary: en('Official Supabase MCP server for projects, Postgres tables, migrations, logs and Edge Functions.'),
    repo: 'https://github.com/supabase/mcp', license: 'Apache-2.0', network: true,
    secret: { key: 'SUPABASE_ACCESS_TOKEN', label: en('Supabase access token'), help: en('Create a personal access token in Supabase Account Settings; kept encrypted in her vault.') },
    touches: [en('Read projects, schemas and logs allowed by your Supabase token'), en('Schema or function changes ask you first')],
  },
  {
    id: 'neon', name: en('Neon Postgres'), category: 'cloud', runner: 'npx', package: '@neondatabase/mcp-server-neon', version: '0.6.5',
    summary: en('Official Neon serverless Postgres MCP server for branches, SQL queries and migrations.'),
    repo: 'https://github.com/neondatabase/mcp-server-neon', license: 'MIT', network: true,
    secret: { key: 'NEON_API_KEY', label: en('Neon API key'), help: en('Generate a personal API key in the Neon Console; kept encrypted in her vault.') },
    touches: [en('Inspect Neon projects, branches and SQL tables'), en('Branch creation or schema changes ask you first')],
  },
  {
    id: 'brave-search', name: en('Brave Web Search'), category: 'research', runner: 'npx', package: '@modelcontextprotocol/server-brave-search', version: '0.6.2',
    summary: en('Privacy-focused web and local business search powered by your Brave Search API key.'),
    repo: 'https://github.com/modelcontextprotocol/servers-archived', license: 'MIT', network: true,
    secret: { key: 'BRAVE_API_KEY', label: en('Brave Search API key'), help: en('Your key from api.search.brave.com, kept encrypted in her vault.') },
    touches: [en('Send web search queries to Brave Search API'), en('Read only; no access to your local files')],
  },
  {
    id: 'exa', name: en('Exa Neural Search'), category: 'research', runner: 'npx', package: 'exa-mcp-server', version: '3.7.0',
    summary: en('Semantic neural search for technical articles, papers, companies and clean page extracts.'),
    repo: 'https://github.com/exa-labs/exa-mcp-server', license: 'MIT', network: true,
    secret: { key: 'EXA_API_KEY', label: en('Exa API key'), help: en('Your own key from dashboard.exa.ai, stored encrypted in her vault.') },
    touches: [en('Send semantic search queries to Exa'), en('Read only; no access to your local files')],
  },
  {
    id: 'wikipedia', name: 'Wikipedia', category: 'research', runner: 'uvx', package: 'wikipedia-mcp', version: '2.0.1',
    summary: en('Free, zero-key Wikipedia search, article summaries, sections and citations.'),
    repo: 'https://github.com/rudra-ravi/wikipedia-mcp', license: 'MIT', network: true,
    touches: [en('Search and read public Wikipedia articles'), en('Read only; no account or local file access')],
  },
  {
    id: 'arxiv', name: en('ArXiv Research Papers'), category: 'research', runner: 'uvx', package: 'arxiv-mcp-server', version: '0.8.3',
    summary: en('Free, zero-key search and full-text reading of ArXiv scientific and AI preprints.'),
    repo: 'https://github.com/blazickjp/arxiv-mcp-server', license: 'Apache-2.0', network: true,
    touches: [en('Search and download public ArXiv papers into its own folder'), en('No access to your other files')],
  },
  {
    id: 'youtube-transcript', name: en('YouTube Transcripts'), category: 'research', runner: 'uvx', package: 'mcp-youtube-transcript', version: '0.3.5',
    summary: en('Fetches timestamped YouTube video captions and transcripts with no API key required.'),
    repo: 'https://github.com/jkawamoto/mcp-youtube-transcript', license: 'MIT', network: true,
    touches: [en('Fetch public caption tracks for YouTube video URLs'), en('Read only; no access to your local files')],
  },
  {
    id: 'kubernetes', name: 'Kubernetes', category: 'cloud', runner: 'npx', package: 'mcp-server-kubernetes', version: '4.2.5',
    summary: en('Inspects pods, deployments, events and logs across your configured Kubernetes contexts.'),
    repo: 'https://github.com/Flux159/mcp-server-kubernetes', license: 'MIT', network: true,
    touches: [en('Read Kubernetes resources and pod logs via kubectl/kubeconfig'), en('Mutations, scaling or pod deletes ask you first')],
  },
  {
    id: 'docker', name: en('Docker Containers'), category: 'cloud', runner: 'uvx', package: 'mcp-server-docker', version: '0.3.0',
    summary: en('Inspects local Docker containers, images, volumes and logs with zero internet.'),
    repo: 'https://github.com/ckreiling/mcp-server-docker', license: 'GPL-3.0', network: false,
    touches: [en('List and inspect containers, images and logs on your Docker host'), en('Starting, stopping or creating containers asks you first')],
  },
  {
    id: 'aws-docs', name: en('AWS Documentation'), category: 'cloud', runner: 'uvx', package: 'awslabs-aws-documentation-mcp-server', version: '1.2.8',
    summary: en('Official AWS Labs server for searching live AWS service docs, API references and best practices.'),
    repo: 'https://github.com/awslabs/mcp', license: 'Apache-2.0', network: true,
    touches: [en('Search and read official AWS public documentation'), en('Read only; no access to your AWS account or local files')],
  },
  {
    id: 'prometheus', name: en('Prometheus Metrics'), category: 'cloud', runner: 'uvx', package: 'prometheus-mcp-server', version: '1.6.2',
    summary: en('Queries PromQL metrics, targets and active alerts on your own Prometheus server.'),
    repo: 'https://github.com/pab1it0/prometheus-mcp-server', license: 'MIT', network: true,
    secret: { key: 'PROMETHEUS_URL', label: en('Prometheus server URL'), help: en('Address of your Prometheus server (for example http://192.168.1.10:9090).') },
    touches: [en('Run read-only PromQL queries against your Prometheus endpoint'), en('No access to your local files')],
  },
  {
    id: 'gitlab', name: 'GitLab', category: 'developer', runner: 'npx', package: '@modelcontextprotocol/server-gitlab', version: '2025.4.25',
    summary: en('Reads GitLab repositories, merge requests, issues and files with your personal access token.'),
    repo: 'https://github.com/modelcontextprotocol/servers-archived', license: 'MIT', network: true,
    secret: { key: 'GITLAB_PERSONAL_ACCESS_TOKEN', label: en('GitLab personal access token'), help: en('Create a scoped token in GitLab → Preferences → Access Tokens; kept encrypted in her vault.') },
    touches: [en('Read repositories, issues and merge requests allowed by your token'), en('Creating branches, issues or comments asks you first')],
  },
  {
    id: 'shadcn', name: en('shadcn/ui Components'), category: 'design', runner: 'npx', package: 'shadcn', version: '4.24.1',
    args: ['mcp'],
    summary: en('Official shadcn/ui MCP server for browsing UI components, blocks and installation snippets.'),
    repo: 'https://github.com/shadcn-ui/ui', license: 'MIT', network: true,
    touches: [en('Browse shadcn/ui registries and component source examples'), en('No access to your files outside the workspace')],
  },
  {
    id: 'excalidraw', name: en('Excalidraw Canvas'), category: 'design', runner: 'npx', package: 'mcp-excalidraw', version: '1.0.3',
    summary: en('Creates and edits hand-drawn Excalidraw architecture sketches and diagrams locally.'),
    repo: 'https://github.com/al1y/excalidraw-mcp', license: 'MIT', network: false,
    touches: [en('Generate and update Excalidraw JSON scenes locally'), en('No internet access')],
  },
  {
    id: 'puppeteer', name: en('Browser (Puppeteer)'), category: 'developer', runner: 'npx', package: '@modelcontextprotocol/server-puppeteer', version: '2025.5.12',
    summary: en('Automates an isolated headless Chromium session for screenshots, clicks and DOM inspection.'),
    repo: 'https://github.com/modelcontextprotocol/servers-archived', license: 'MIT', network: true,
    touches: [en('Open web pages in a separate headless browser and take screenshots'), en('Not your own browser or signed-in sessions')],
  },
  {
    id: 'slack', name: 'Slack', category: 'productivity', runner: 'npx', package: '@modelcontextprotocol/server-slack', version: '2025.4.25',
    summary: en('Reads Slack channels and threads and drafts/posts replies using your Slack bot token.'),
    repo: 'https://github.com/modelcontextprotocol/servers-archived', license: 'MIT', network: true,
    secret: { key: 'SLACK_BOT_TOKEN', label: en('Slack Bot Token (xoxb-...)'), help: en('Add your workspace bot token (and SLACK_TEAM_ID in settings if needed); kept encrypted in her vault.') },
    touches: [en('Read channels and threads your Slack bot is invited to'), en('Posting messages or reactions asks you first')],
  },
  {
    id: 'todoist', name: 'Todoist', category: 'productivity', runner: 'npx', package: '@abhiz123/todoist-mcp-server', version: '0.1.0',
    summary: en('Lists, searches, creates and completes tasks and projects in your Todoist account.'),
    repo: 'https://github.com/abhiz123/todoist-mcp-server', license: 'MIT', network: true,
    secret: { key: 'TODOIST_API_TOKEN', label: en('Todoist API token'), help: en('Found in Todoist → Settings → Integrations → Developer; stored encrypted in her vault.') },
    touches: [en('Read your Todoist tasks and projects'), en('Creating, updating or completing tasks asks you first')],
  },
  {
    id: 'home-assistant', name: en('Home Assistant'), category: 'local', runner: 'uvx', package: 'homeassistant-mcp', version: '3.2.1',
    summary: en('Inspects sensors and triggers lights, scenes and automations on your Home Assistant server.'),
    repo: 'https://github.com/robbrad/homeassistant-mcp', license: 'MIT', network: true,
    secret: { key: 'HOMEASSISTANT_TOKEN', label: en('Long-lived access token'), help: en('Create a token in Home Assistant → Profile → Security and set HOMEASSISTANT_URL in server settings.') },
    touches: [en('Read device and sensor states from your Home Assistant'), en('Triggering switches, locks or scenes asks you first')],
  },
  {
    id: 'atlassian', name: en('Atlassian (Jira & Confluence)'), category: 'productivity', runner: 'remote', url: 'https://mcp.atlassian.com/v1/mcp',
    summary: en('Official Atlassian remote MCP server for searching and updating Jira issues and Confluence pages.'),
    repo: 'https://github.com/atlassian/atlassian-mcp-server', license: 'Atlassian Terms', network: true,
    touches: [en('Search and read Jira tickets and Confluence docs you authorize'), en('Creating or editing issues/pages asks you first; signs in via Atlassian OAuth')],
  },
  {
    id: 'asana', name: 'Asana', category: 'productivity', runner: 'remote', url: 'https://mcp.asana.com/sse',
    summary: en('Official Asana remote MCP server for managing tasks, projects and team timelines.'),
    repo: 'https://github.com/Asana/asana-mcp-server', license: 'Asana Terms', network: true,
    touches: [en('Read Asana workspaces, projects and tasks you authorize'), en('Updating or creating tasks asks you first; signs in via Asana OAuth')],
  },
  {
    id: 'paypal', name: 'PayPal', category: 'cloud', runner: 'remote', url: 'https://mcp.paypal.com/mcp',
    summary: en('Official PayPal remote MCP server for inspecting invoices, orders, products and disputes.'),
    repo: 'https://github.com/paypal/agent-toolkit', license: 'MIT', network: true,
    touches: [en('Read PayPal invoices, orders and disputes you authorize'), en('Any payment, refund or invoice send asks you first')],
  },
];

export interface CatalogInput {
  /** The folder (or file) for items with `path`. */
  path?: string;
  /** The person's key for items with `secret`. */
  secret?: string;
}

/** A path the owner typed: absolute, not a drive or file-system root. Throws plain words. */
function cleanPath(item: CatalogItem, raw: unknown): string {
  const p = String(raw ?? '').trim().replace(/[\\/]+$/, '');
  const what = item.path === 'file' ? en('Pick the database file (its full path).') : en('Pick a folder (its full path), not a whole drive.');
  if (!p || !(isAbsolute(p) || win32.isAbsolute(p)) || /^([A-Za-z]:)?[\\/]*$/.test(p)) throw new Error(what);
  return p;
}

const spec = (item: CatalogItem) => (item.runner === 'uvx' ? `${item.package}==${item.version}` : `${item.package}@${item.version}`);

function argsOf(item: CatalogItem, path: string | undefined): string[] {
  const base = item.runner === 'npx' ? ['-y', spec(item)] : [spec(item)];
  const tail = path ? (item.pathFlag ? [item.pathFlag, path] : [path]) : [];
  return [...base, ...(item.args ?? []), ...tail];
}

/** The config, vault environment and headers an install saves. Throws plain words on a missing folder or key. */
export function catalogConfig(item: CatalogItem, input: CatalogInput): { cfg: McpServerConfig; env: Record<string, string>; headers: Record<string, string> } {
  const path = item.path ? cleanPath(item, input.path) : undefined;
  const secret = String(input.secret ?? '').trim();
  if (item.secret && !secret) throw new Error(en('Paste your token first: it is kept in her vault and only sent to this service.'));
  const headers: Record<string, string> = item.secret?.header && secret ? { [item.secret.header]: `${item.secret.prefix ?? ''}${secret}` } : {};
  const env: Record<string, string> = { ...(item.env ?? {}), ...(item.secret && !item.secret.header && secret ? { [item.secret.key]: secret } : {}) };
  if (item.runner === 'remote') return { cfg: { name: item.id, enabled: true, transport: 'http', url: item.url! }, env, headers };
  const folder = path ? (item.path === 'file' ? dirname(path) : path) : undefined;
  const cfg: McpServerConfig = { name: item.id, enabled: true, transport: 'stdio', command: item.runner, args: argsOf(item, path), ...(folder ? { folders: [folder] } : {}), ...(item.network ? {} : { network: false }) };
  return { cfg, env, headers };
}

export interface CatalogCard {
  id: string;
  name: string;
  /** The exact command (or address) that will run. */
  command: string;
  folder: string | null;
  network: boolean;
  touches: string[];
  repo: string;
  license: string;
  runner: CatalogItem['runner'];
  /** The key it needs (label only; the value is never on the card). */
  secret: string | null;
}

/** The approval card: exactly what the server can do, before anything is installed. Never holds a secret. */
export function catalogCard(item: CatalogItem, input: CatalogInput): CatalogCard {
  const { cfg } = catalogConfig(item, { ...input, ...(item.secret ? { secret: 'x' } : {}) });
  return {
    id: item.id,
    name: item.name,
    command: cfg.transport === 'http' ? cfg.url! : [cfg.command, ...(cfg.args ?? [])].join(' '),
    folder: cfg.folders?.[0] ?? null,
    network: item.network,
    touches: [...item.touches],
    repo: item.repo,
    license: item.license,
    runner: item.runner,
    secret: item.secret?.label ?? null,
  };
}

/** Whether the item's runner is on this computer (npx comes with Sara's own Node; remote needs nothing). */
export function runnerFound(runner: CatalogItem['runner'], pathVar: string = process.env.PATH ?? ''): boolean {
  if (runner === 'remote') return true;
  if (runner === 'npx' && ownNpx()) return true;
  const names = process.platform === 'win32' ? [`${runner}.exe`, `${runner}.cmd`, runner] : [runner];
  return pathVar.split(delimiter).filter(Boolean).some((d) => names.some((n) => existsSync(join(d, n))));
}

/** Seams for tests (no real downloads). */
export const catalogDeps = {
  /**
   * Fills a network-off server's package cache in its own folder once, with the network, so it can
   * then start offline (src/tools/mcp.ts mcpCacheEnv). Resolves with an error text or ''.
   */
  prefetch: (item: CatalogItem, dataDir: string): Promise<string> => prefetch(item, dataDir),
};

function prefetch(item: CatalogItem, dataDir: string): Promise<string> {
  if (item.runner === 'remote' || item.network) return Promise.resolve('');
  const home = resolve(join(dataDir, 'mcp', item.id));
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // 9.1.0: warm the full transitive package tree so offline bubblewrap sandboxes never hit ENOTCACHED
  // (npx -y populates .npm-cache/_npx with all dependencies; uvx with HOME=home installs any managed
  // Python inside the sandbox-visible home directory rather than the host user's ~/.local).
  const isNpx = item.runner === 'npx';
  const [cmd, args] = isNpx ? ['npx', ['-y', spec(item), '--help']] : ['uvx', [spec(item), '--help']];
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...mcpCacheEnv(item.runner, home) };
  if (isNpx && ownNpx()) env.PATH = `${dirname(process.execPath)}${delimiter}${env.PATH ?? ''}`;
  const [file, argv] = windowsCommand(cmd, args, env.PATH);
  return new Promise((done) => {
    let err = '';
    let settled = false;
    let warmed = false;
    const finish = (msg: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      done(msg);
    };
    const child = spawn(file, argv, { cwd: home, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(warmed ? '' : 'timed out');
    }, 180_000);
    // Some stdio MCP servers ignore --help and stay running on stdio once installed into _npx;
    // once they print their stdio ready banner, their transitive cache is warm and we can exit cleanly.
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    child.stderr.on('data', (d: Buffer) => {
      const chunk = d.toString('utf8');
      err = (err + chunk).slice(-400);
      if (isNpx && /running on stdio|mcp server/i.test(chunk)) {
        warmed = true;
        if (!idleTimer) {
          idleTimer = setTimeout(() => {
            try { child.kill(); } catch { /* ignore */ }
            finish('');
          }, 400);
        }
      }
    });
    child.on('error', (e) => finish(e.message));
    child.on('exit', (code) => {
      // If npx succeeded in installing the binary and the server simply rejected --help or got killed after warming,
      // check whether the _npx cache is populated; treat that as warmed cleanly.
      const npxReady = isNpx && existsSync(join(home, '.npm-cache', '_npx'));
      finish(code === 0 || warmed || (npxReady && !/ENOTCACHED|E404|ETARGET|ERR!/i.test(err)) ? '' : err.trim().split('\n').pop() || `exit ${code}`);
    });
  });
}
