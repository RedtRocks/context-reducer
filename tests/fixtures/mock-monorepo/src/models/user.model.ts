/**
 * User model — core data model.
 * Imported by auth.service and user.controller.
 * No local imports (leaf in outward direction).
 */

export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  createdAt: Date;
}

export type UserRole = 'admin' | 'user' | 'guest';

export class UserModel {
  private store: Map<string, User> = new Map();

  async findById(id: string): Promise<User | null> {
    return this.store.get(id) ?? null;
  }

  async findByEmail(email: string): Promise<User | null> {
    for (const user of this.store.values()) {
      if (user.email === email) return user;
    }
    return null;
  }

  async create(data: Partial<User>): Promise<User> {
    const user: User = {
      id: Math.random().toString(36).slice(2),
      email: data.email ?? '',
      name: data.name ?? '',
      role: data.role ?? 'user',
      createdAt: new Date(),
    };
    this.store.set(user.id, user);
    return user;
  }

  async findAll(): Promise<User[]> {
    return Array.from(this.store.values());
  }

  static validateEmail(email: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  }
}

export const USER_TABLE = 'users';
