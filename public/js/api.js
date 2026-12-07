async function req(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${method} ${url} failed (${res.status})`);
  return data;
}

export const meta = () => req('GET', '/api/meta');
export const reloadMcp = () => req('POST', '/api/mcp/reload', {});
export const listWorkflows = () => req('GET', '/api/workflows');
export const getWorkflow = (id) => req('GET', `/api/workflows/${id}`);
export const createWorkflow = (wf) => req('POST', '/api/workflows', wf || {});
export const saveWorkflow = (wf) => req('PUT', `/api/workflows/${wf.id}`, wf);
export const deleteWorkflow = (id) => req('DELETE', `/api/workflows/${id}`);
export const startRun = (workflow, input) => req('POST', '/api/runs', { workflow, input });
export const listRuns = () => req('GET', '/api/runs');
export const getRun = (id) => req('GET', `/api/runs/${id}`);
export const cancelRun = (id) => req('POST', `/api/runs/${id}/cancel`, {});
export const decide = (runId, approvalId, approve) => req('POST', `/api/runs/${runId}/approvals/${approvalId}`, { approve });
export const getPersistedMemory = (wfId) => req('GET', `/api/workflows/${wfId}/memory`);
export const clearPersistedMemory = (wfId) => req('DELETE', `/api/workflows/${wfId}/memory`);
