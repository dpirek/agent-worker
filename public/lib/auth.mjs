let login;
export async function authenticatedFetch(url, options = {}) {
  let response = await fetch(url, options);
  if (response.status !== 401) return response;
  login ||= (async () => {
    const token = window.prompt('Enter this worker’s A2A bearer token to open the console.');
    if (!token) throw new Error('A worker token is required.');
    const result = await fetch('/api/session', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    if (!result.ok) throw new Error('The worker token was not accepted.');
  })().finally(() => { login = null; });
  await login;
  return fetch(url, options);
}
