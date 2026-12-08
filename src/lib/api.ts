import { useAuthStore } from '../store/authStore';

export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(input, {
    ...init,
    credentials: 'same-origin'
  });

  if (res.status === 401) {
    useAuthStore.getState().clearSession();
  }

  return res;
}
