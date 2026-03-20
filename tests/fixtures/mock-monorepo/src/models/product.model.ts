/**
 * Product model — disconnected from the user auth graph.
 */

export interface Product {
  id: string;
  name: string;
  price: number;
  inStock: boolean;
}

export type ProductCategory = 'electronics' | 'clothing' | 'food' | 'other';

export class ProductModel {
  private store: Map<string, Product> = new Map();

  async findById(id: string): Promise<Product | null> {
    return this.store.get(id) ?? null;
  }

  async findAll(): Promise<Product[]> {
    return Array.from(this.store.values());
  }

  async create(data: Partial<Product>): Promise<Product> {
    const product: Product = {
      id: Math.random().toString(36).slice(2),
      name: data.name ?? '',
      price: data.price ?? 0,
      inStock: data.inStock ?? true,
    };
    this.store.set(product.id, product);
    return product;
  }
}

export const PRODUCT_TABLE = 'products';
