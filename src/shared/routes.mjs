import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import path from "node:path";
import { normalizeKeyDirectory, resolveStateDir, sameDirectory } from "./state.mjs";

export const ROUTES_FILE_NAME = "routes.json";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizedProjectId(route) {
  return route?.paperclipProjectId ?? route?.projectId ?? null;
}

export function validateSessionId(value) {
  if (typeof value !== "string" || !/^ses_[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("session must look like ses_...");
  }
  return value;
}

export function validateThreadId(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error("codex thread must be a UUID thread id");
  }
  return value;
}

export function resolveRoutesFile(options = {}) {
  if (typeof options.routesFile === "string" && options.routesFile.trim()) return path.resolve(options.routesFile.trim());
  if (typeof options.file === "string" && options.file.trim()) return path.resolve(options.file.trim());
  return path.join(resolveStateDir(options), ROUTES_FILE_NAME);
}

export function loadRoutes(options = {}) {
  const file = resolveRoutesFile(options);
  if (!existsSync(file)) return { version: 1, routes: [] };

  let parsed;

  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("routes file is not valid JSON");
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.routes)) return { version: 1, routes: [] };

  return { version: 1, routes: parsed.routes.filter(isPlainObject) };
}

export function saveRoutes(registry, options = {}) {
  const file = resolveRoutesFile(options);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, routes: registry.routes }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, file);

  return file;
}

export function isProjectOnlyRoute(route) {
  return isPlainObject(route) && Boolean(route.projectOnly) && !route.session && !route.targetSession;
}

export function normalizeRoute(route, index = 0) {
  if (!isPlainObject(route)) throw new Error(`route #${index + 1} must be an object`);

  const project = normalizeKeyDirectory(route.project);
  if (!project) throw new Error(`route #${index + 1} requires project`);

  const hasSession = route.session !== undefined && route.session !== null && route.session !== "" ||
    route.targetSession !== undefined && route.targetSession !== null && route.targetSession !== "";
  if (!hasSession && route.projectOnly) return normalizeProjectRoute(route, index);

  const session = validateSessionId(route.session ?? route.targetSession);
  const thread = validateThreadId(route.codexThread ?? route.thread ?? null);

  return {
    project,
    session,
    ...(thread ? { codexThread: thread } : {}),
    ...(typeof route.agentId === "string" && route.agentId.trim() ? { agentId: route.agentId.trim() } : {}),
    ...(typeof route.companyId === "string" && route.companyId.trim() ? { companyId: route.companyId.trim() } : {}),
    ...(typeof route.projectId === "string" && route.projectId.trim() ? { projectId: route.projectId.trim() } : {}),
    ...(typeof route.paperclipProjectId === "string" && route.paperclipProjectId.trim()
      ? { paperclipProjectId: route.paperclipProjectId.trim() }
      : {}),
    ...(typeof route.label === "string" && route.label.trim() ? { label: route.label.trim() } : {})
  };
}

export function normalizeProjectRoute(route, index = 0) {
  if (!isPlainObject(route)) throw new Error(`route #${index + 1} must be an object`);

  const project = normalizeKeyDirectory(route.project);
  if (!project) throw new Error(`route #${index + 1} requires project`);

  const thread = validateThreadId(route.codexThread ?? route.thread ?? null);
  if (!thread) throw new Error(`project route #${index + 1} requires --codex-thread <uuid>`);

  return {
    project,
    projectOnly: true,
    codexThread: thread,
    ...(typeof route.label === "string" && route.label.trim() ? { label: route.label.trim() } : {})
  };
}

export function validateRoute(route, index = 0) {
  return normalizeRoute(route, index);
}

export function findRouteByProject(registry, project) {
  const wanted = normalizeKeyDirectory(project);
  if (!wanted) return null;

  return (
    registry.routes.filter((route) => route.session && sameDirectory(route.project, wanted))[0] ?? null
  );
}

export function findRoutesByProject(registry, project) {
  const wanted = normalizeKeyDirectory(project);
  if (!wanted) return [];

  return registry.routes.filter((route) => route.session && sameDirectory(route.project, wanted));
}

export function findProjectRoute(registry, project) {
  const wanted = normalizeKeyDirectory(project);
  if (!wanted) return null;

  return (
    registry.routes.filter((route) => route.projectOnly && !route.session && sameDirectory(route.project, wanted))[0] ?? null
  );
}

export function findRoutesForDirectory(registry, project) {
  const wanted = normalizeKeyDirectory(project);
  if (!wanted) return [];

  return registry.routes.filter((route) => sameDirectory(route.project, wanted));
}

export function findRouteBySession(registry, session) {
  return registry.routes.find((route) => route.session === session) ?? null;
}

export function findRouteByPaperclipExact(registry, { agentId, projectId, companyId } = {}) {
  if (!agentId) return null;

  const candidates = registry.routes.filter((route) => route.agentId === agentId);
  if (candidates.length === 0) return null;

  const wantedProject = projectId ?? null;
  const wantedCompany = companyId ?? null;
  const exact = candidates.filter((route) => {
    const routeProject = normalizedProjectId(route) ?? null;
    const routeCompany = route.companyId ?? null;

    return routeProject === wantedProject && routeCompany === wantedCompany;
  });

  return exact.length === 1 ? exact[0] : null;
}

export function findRouteByPaperclip(registry, params = {}) {
  return findRouteByPaperclipExact(registry, params);
}

export function resolveTaskRoute({ targetSession, project, explicitThread = null, options = {} }) {
  const registry = loadRoutes(options);
  const bySession = findRouteBySession(registry, targetSession);
  const byProject = findRouteByProject(registry, project);
  const route = bySession ?? byProject;

  if (route && bySession && byProject && sameDirectory(bySession.project, project) && bySession.session === targetSession) {
    if (explicitThread) return { thread: explicitThread, source: "request", route: bySession };
    if (bySession.codexThread) return { thread: bySession.codexThread, source: "registry", route: bySession };

    return { thread: null, source: "none", route: bySession };
  }

  if (route) {
    const exactPair = Boolean(bySession && byProject && sameDirectory(bySession.project, project) && bySession.session === targetSession);

    if (!exactPair) {
      return { thread: null, source: "mismatch", route: null, error: "project/session pair is not registered" };
    }

    if (explicitThread) return { thread: explicitThread, source: "request", route };
    if (route.codexThread) return { thread: route.codexThread, source: "registry", route };

    return { thread: null, source: "none", route };
  }

  if (registry.routes.length > 0) {
    return { thread: null, source: "unregistered", route: null, error: "project/session pair is not registered" };
  }

  if (explicitThread) return { thread: explicitThread, source: "request", route: null };

  if (typeof options.legacyCodexTarget === "string" && options.legacyCodexTarget) {
    return { thread: validateThreadId(options.legacyCodexTarget), source: "legacy", route: null };
  }

  return { thread: null, source: "none", route: null };
}

export function routeFromMapping(mapping) {
  if (!mapping || !mapping.agentId || !(mapping.targetSession ?? mapping.session) || !mapping.project) return null;

  return normalizeRoute({
    project: mapping.project,
    session: mapping.targetSession ?? mapping.session,
    agentId: mapping.agentId,
    companyId: mapping.companyId,
    projectId: mapping.projectId,
    paperclipProjectId: mapping.paperclipProjectId ?? mapping.projectId,
    codexThread: mapping.codexThread ?? null
  });
}

export function registerRoute(route, options = {}) {
  const registry = loadRoutes(options);
  const normalized = normalizeRoute(route, registry.routes.length);
  const bySession = registry.routes.findIndex((item) => item.session === normalized.session);

  if (bySession !== -1) {
    const existing = registry.routes[bySession];

    if (!sameDirectory(existing.project, normalized.project)) {
      throw new Error("session is already registered for another project");
    }

    if (options.add) {
      registry.routes[bySession] = { ...existing, ...normalized };
      const file = saveRoutes(registry, options);

      return { route: registry.routes[bySession], replaced: true, added: false, file, registry };
    }
  }

  if (options.add) {
    const existingForProject = registry.routes.find((item) => sameDirectory(item.project, normalized.project) && item.session === normalized.session);

    if (existingForProject) {
      const index = registry.routes.indexOf(existingForProject);
      registry.routes[index] = { ...existingForProject, ...normalized };
      const file = saveRoutes(registry, options);

      return { route: registry.routes[index], replaced: true, added: false, file, registry };
    }

    registry.routes.push(normalized);
    const file = saveRoutes(registry, options);

    return { route: normalized, replaced: false, added: true, file, registry };
  }

  const byProject = registry.routes.findIndex(
    (item) => item.session && sameDirectory(item.project, normalized.project)
  );

  if (bySession !== -1 && bySession !== byProject) {
    throw new Error("session is already registered for another project");
  }

  if (byProject !== -1 && registry.routes[byProject].session !== normalized.session) {
    if (registry.routes.some((item, index) => index !== byProject && item.session === normalized.session)) {
      throw new Error("session is already registered for another project");
    }

    registry.routes[byProject] = normalized;
    saveRoutes(registry, options);

    return { route: normalized, replaced: true, file: resolveRoutesFile(options), registry };
  }

  const replaced = byProject !== -1;

  if (replaced) registry.routes[byProject] = { ...registry.routes[byProject], ...normalized };
  else registry.routes.push(normalized);

  const file = saveRoutes(registry, options);

  return { route: replaced ? registry.routes[byProject] : normalized, replaced, file, registry };
}

export function registerProjectRoute(route, options = {}) {
  const registry = loadRoutes(options);
  const normalized = normalizeProjectRoute(route, registry.routes.length);
  const existingIndex = registry.routes.findIndex(
    (item) => item.projectOnly && !item.session && sameDirectory(item.project, normalized.project)
  );

  if (existingIndex !== -1) {
    const merged = { ...registry.routes[existingIndex], ...normalized };
    registry.routes[existingIndex] = merged;
    const file = saveRoutes(registry, options);

    return { route: merged, replaced: true, added: false, file, registry };
  }

  registry.routes.push(normalized);
  const file = saveRoutes(registry, options);

  return { route: normalized, replaced: false, added: true, file, registry };
}

export function removeRoute(selector, options = {}) {
  const registry = loadRoutes(options);
  const before = registry.routes.length;

  registry.routes = registry.routes.filter((route) => {
    if (selector.project) return !sameDirectory(route.project, selector.project);
    if (selector.session) return route.session !== selector.session;

    return true;
  });

  if (registry.routes.length === before) return { removed: 0, registry };

  saveRoutes(registry, options);

  return { removed: before - registry.routes.length, registry };
}

export function listRoutes(options = {}) {
  return loadRoutes(options).routes;
}

export function routesForMapping(options = {}) {
  const list = Array.isArray(options.routes) ? options.routes.map((route, index) => normalizeRoute(route, index)) : loadRoutes(options).routes;

  return list;
}
