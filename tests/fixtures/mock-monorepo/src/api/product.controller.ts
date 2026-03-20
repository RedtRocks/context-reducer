/**
 * Product controller — disconnected from the user auth graph.
 * Imports: product.model only
 */
import { ProductModel } from '../models/product.model.js';
import type { Product } from '../models/product.model.js';

export class ProductController {
  private productModel: ProductModel;

  constructor() {
    this.productModel = new ProductModel();
  }

  async getProduct(id: string): Promise<Product | null> {
    return this.productModel.findById(id);
  }

  async listProducts(): Promise<Product[]> {
    return this.productModel.findAll();
  }
}
