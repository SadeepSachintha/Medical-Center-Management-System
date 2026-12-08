import { create } from 'zustand';

export interface User {
  id: string;
  name: string;
  username: string;
  role: 'admin' | 'doctor' | 'receptionist' | 'pharmacist';
  specialty: string;
}

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  authChecked: boolean;
  login: (user: User) => void;
  logout: () => Promise<void>;
  checkAuth: () => Promise<void>;
  clearSession: () => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  isAuthenticated: false,
  authChecked: false,

  login: (user) => {
    set({ user, isAuthenticated: true, authChecked: true });
  },

  clearSession: () => {
    set({ user: null, isAuthenticated: false, authChecked: true });
  },

  logout: async () => {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin'
      });
    } catch {
      // Clear local session even if request fails
    }
    set({ user: null, isAuthenticated: false, authChecked: true });
  },

  checkAuth: async () => {
    localStorage.removeItem('mcms_user');
    try {
      const res = await fetch('/api/auth/me', {
        credentials: 'same-origin'
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.user) {
          set({ user: data.user, isAuthenticated: true, authChecked: true });
          return;
        }
      }
    } catch {
      // Ignore network errors during initial auth probe
    }
    set({ user: null, isAuthenticated: false, authChecked: true });
  }
}));
