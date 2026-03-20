/**
 * User controller — entry point for the user API.
 * Imports: auth.service, user.model
 */
import { AuthService } from '../auth/auth.service.js';
import { UserModel } from '../models/user.model.js';
import type { User } from '../models/user.model.js';

export class UserController {
  private authService: AuthService;
  private userModel: UserModel;

  constructor() {
    this.authService = new AuthService();
    this.userModel = new UserModel();
  }

  async login(email: string, password: string): Promise<string> {
    const user = await this.userModel.findByEmail(email);
    if (!user) throw new Error('User not found');
    return this.authService.login(email, password);
  }

  async getUser(id: string): Promise<User | null> {
    return this.userModel.findById(id);
  }

  async createUser(data: Partial<User>): Promise<User> {
    return this.userModel.create(data);
  }
}
