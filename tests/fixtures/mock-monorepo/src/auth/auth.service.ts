/**
 * Auth service — imports jwt.util and user.model.
 * This is an intermediate node in the graph.
 */
import { generateToken, verifyToken } from '../auth/jwt.util.js';
import { UserModel } from '../models/user.model.js';
import type { User } from '../models/user.model.js';

export class AuthService {
  private userModel: UserModel;

  constructor() {
    this.userModel = new UserModel();
  }

  async login(email: string, password: string): Promise<string> {
    const user = await this.userModel.findByEmail(email);
    if (!user) throw new Error('Invalid credentials');
    // In real code, compare password hash here
    return generateToken(user.id);
  }

  async validateToken(token: string): Promise<User | null> {
    const payload = verifyToken(token);
    if (!payload) return null;
    return this.userModel.findById(payload.userId);
  }

  async logout(userId: string): Promise<void> {
    // Token invalidation would go here
    void userId;
  }
}
