import { createA2AServer } from "./a2a-server.js";
import { OFFICE_MCP_INSTRUCTIONS } from "./office-mcp.js";
import { instrumentModelClient, sanitizeActivity } from './activity.js';
import fs from "node:fs/promises";
import path from "node:path";

import { CodingAgent } from "./agent.js";
import { environmentSystemPrompts } from "./env-config.js";
import { loadMcpTools } from "./mcp.js";
import { createModelClient } from "./openai.js";
import { providerConfiguration } from "./provider-config.js";
import { createTools } from "./tools/index.js";
import { DEFAULT_SYSTEM_PROMPTS } from "./system-prompts.js";


const DEFAULT_TOOLS = [
  "list_files", "read_file", "write_file", "search_files", "curl", "run_command",
];
const AGENT_SKILLS = [{
  id: "coding-task",
  name: "Coding Task",
  description: "Inspect, modify, and validate a software workspace.",
}];

function diagnosticUrl(value) {
  try {
    const url = new URL(value);
    if (url.username) url.username = "[redacted]";
    if (url.password) url.password = "[redacted]";
    for (const key of url.searchParams.keys()) {
      if (/(?:api[_-]?key|token|secret|password|auth)/i.test(key)) {
        url.searchParams.set(key, "[redacted]");
      }
    }
    return url.toString();
  } catch {
    return String(value);
  }
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function configuredTools(env = process.env) {
  if (!Object.hasOwn(env, "WORKER_TOOLS")) return DEFAULT_TOOLS;
  return String(env.WORKER_TOOLS).split(",").map((name) => name.trim()).filter(Boolean);
}

function configuredSkills(env = process.env) {
  if (!String(env.WORKER_SKILLS || "").trim()) return AGENT_SKILLS;
  let skills;
  try { skills = JSON.parse(env.WORKER_SKILLS); } catch {
    throw new Error("WORKER_SKILLS must be a JSON array.");
  }
  if (!Array.isArray(skills)) throw new Error("WORKER_SKILLS must be a JSON array.");
  return skills.map((skill, index) => {
    if (!skill || typeof skill !== "object" || Array.isArray(skill)) {
      throw new Error(`WORKER_SKILLS entry ${index + 1} must be an object.`);
    }
    const normalized = {
      id: String(skill.id || "").trim(),
      name: String(skill.name || "").trim(),
      description: String(skill.description || "").trim(),
    };
    if (!normalized.id || !normalized.name || !normalized.description) {
      throw new Error(`WORKER_SKILLS entry ${index + 1} requires id, name, and description.`);
    }
    return normalized;
  });
}

async function ensureWorkerWorkspace(env = process.env, baseDir = process.cwd()) {
  const configuredPath = String(env.WORKER_WORKSPACE || ".workspace").trim() || ".workspace";
  const workspace = path.resolve(baseDir, configuredPath);
  await fs.mkdir(workspace, { recursive: true });
  return fs.realpath(workspace);
}

function messageText(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("message must be an object.");
  const messageId = String(message.messageId || "").trim();
  if (!messageId || messageId.length > 200) throw new Error("message.messageId is required and must be at most 200 characters.");
  if (!Array.isArray(message.parts) || message.parts.length === 0) throw new Error("message.parts must contain at least one text part.");
  const text = message.parts
    .filter((part) => typeof part?.text === "string")
    .map((part) => part.text.trim()).filter(Boolean).join("\n\n");
  if (!text) throw new Error("message.parts must contain non-empty text.");
  return { messageId, text };
}

function workspaceResourceUrl(resourceBaseUrl, relativePath) {
  const encodedPath = String(relativePath)
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part && part !== ".")
    .map(encodeURIComponent)
    .join("/");
  return `${String(resourceBaseUrl).replace(/\/$/, "")}/${encodedPath}`;
}

function appendWorkspaceLinks(markdown, paths, resourceBaseUrl) {
  if (!resourceBaseUrl || paths.length === 0) return String(markdown);
  const links = paths
    .map((filePath) => ({ filePath, url: workspaceResourceUrl(resourceBaseUrl, filePath) }))
    .filter(({ url }) => !String(markdown).includes(url));
  if (links.length === 0) return String(markdown);
  return `${String(markdown).trimEnd()}\n\n### Created files\n\n${links
    .map(({ filePath, url }) => `- [${filePath}](${url})`)
    .join("\n")}`;
}

async function createHarnessRunner({ env = process.env, onInfo = console.error, modelClientFactory = createModelClient } = {}) {
  const workerRoot = await ensureWorkerWorkspace(env);
  const provider = providerConfiguration(env);
  const approval = async () => true;
  const allowedNames = new Set(configuredTools(env));
  return async function runTask(prompt, { resourceBaseUrl = "", workspace = workerRoot, executionControl, officeMcpTools = [], officeHttpOrigin = "", projectId = "central-office", officeTaskId = null, onActivity = () => {} } = {}) {
    const root = await fs.realpath(workspace);
    const relative = path.relative(workerRoot, root);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("Task workspace must be a subdirectory of the worker workspace.");
    }
    const localTools = createTools({ root, approve: approval, env: { ...env, AI_HARNESS_OFFICE_PROJECT_ID: projectId } }).filter((tool) => allowedNames.has(tool.name));
    const mcpTools = await loadMcpTools({ root, env, approve: approval, autoApprove: true, onInfo });
    const createdPaths = new Set();
    // Some provider clients retain chat history internally, so each task gets
    // its own client as well as its own CodingAgent.
    const client = modelClientFactory({
      name: provider.name,
      url: provider.url,
      apiKey: provider.apiKey,
    });
    const report = entry => { try { onActivity(sanitizeActivity(entry)); } catch { /* Best-effort telemetry. */ } };
    instrumentModelClient(client, report, { provider: provider.name, agent: env.WORKER_NAME || 'Worker', projectId, taskId: officeTaskId });
    const systemPrompts = environmentSystemPrompts(env);
    if (officeMcpTools.length) systemPrompts.agent_instructions = `${systemPrompts.agent_instructions || DEFAULT_SYSTEM_PROMPTS.agent_instructions}\n\n${OFFICE_MCP_INSTRUCTIONS}\nOffice HTTP origin: ${officeHttpOrigin}`;
    const agent = new CodingAgent({
      client, tools: [...localTools, ...mcpTools, ...officeMcpTools], model: provider.model, root, approve: approval, onInfo,
      maxTurns: positiveInteger(env.WORKER_MAX_TURNS, 30),
      systemPrompts,
      resourceBaseUrl,
      onEvent(event) {
        if (['tool_start', 'tool_result', 'tool_blocked', 'mcp_call'].includes(event.type)) report({
          category: event.type === 'mcp_call' ? 'mcp' : 'tool', message: `${event.type.replaceAll('_', ' ')} · ${event.name || event.server || ''}`,
          tone: event.output?.ok === false || event.type === 'tool_blocked' ? 'error' : 'tool', metadata: event,
        });
        if (event.type === "tool_result" && ["write_file", "generate_image"].includes(event.name) && event.output?.ok) {
          createdPaths.add(event.output.path);
        }
      },
    });
    const markdown = await agent.run(prompt, { disabledSteps: ["composer"], executionControl });
    return appendWorkspaceLinks(markdown, [...createdPaths], resourceBaseUrl);
  };
}

function workerPublicUrl(baseUrl) {
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("WORKER_PUBLIC_URL must be a credential-free HTTP(S) URL.");
  }
  if (url.hash) throw new Error("WORKER_PUBLIC_URL must not contain a fragment.");
  if (url.search) throw new Error("WORKER_PUBLIC_URL must not contain query parameters.");
  url.hash = "";
  return url.href.replace(/\/$/, "");
}

function agentInfo(baseUrl, env = process.env) {
  const provider = providerConfiguration(env);
  const name = String(env.WORKER_NAME || "Coding Worker Agent").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,99}$/.test(name)) {
    throw new Error("WORKER_NAME must start with an alphanumeric character and contain only letters, numbers, spaces, underscores, or hyphens (100 characters maximum).");
  }
  return {
    name,
    description: env.WORKER_DESCRIPTION || "Completes coding tasks in its configured workspace.",
    url: `${workerPublicUrl(baseUrl)}/a2a`,
    capabilities: {
      skills: configuredSkills(env),
      tools: configuredTools(env),
      mcp: true,
      workspaceArtifacts: true,
    },
    model: {
      provider: provider.name,
      name: provider.model,
      url: diagnosticUrl(provider.url),
    },
  };
}

function agentCard(baseUrl, env = process.env) {
  const info = agentInfo(baseUrl, env);
  const secured = Boolean(env.WORKER_A2A_TOKEN || Object.keys(JSON.parse(env.WORKER_A2A_TOKENS || "{}")).length);
  return {
    name: info.name, description: info.description, version: "2.0.0",
    supportedInterfaces: [{ url: info.url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ["text/plain", "application/json", "application/octet-stream"],
    defaultOutputModes: ["text/plain", "application/json", "application/octet-stream", "application/zip"],
    skills: info.capabilities.skills.map(skill => ({ ...skill, tags: skill.tags || ["development", "testing"] })),
    ...(secured ? {
      securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
      securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    } : {}),
  };
}

function createWorkerServer(options = {}) {
  return createA2AServer({ ...options, agentCard, agentInfo, createHarnessRunner, ensureWorkerWorkspace });
}

export { agentCard, agentInfo, appendWorkspaceLinks, createHarnessRunner, createWorkerServer,
  ensureWorkerWorkspace, messageText, workerPublicUrl };
