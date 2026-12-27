export interface User {
  id: number;
  email: string;
  password: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateUserDto {
  email: string;
  username?: string | null;
  password: string;
  name: string;
}

export interface LoginDto {
  /** Correo o nombre de usuario. */
  identifier: string;
  password: string;
}

export interface UserResponse {
  id: number;
  email: string;
  username?: string;
  name: string;
  imageUrl?: string;
  role?: string;
}

export interface AuthResponse {
  user: UserResponse;
  token: string;
}
