import { RecipeWithComponents, RecipeComponentOption } from "./recipe";

export interface WeekPlanSelection {
  optionId: number;
  option: RecipeComponentOption;
}

export type WeekPlanType = "meal" | "prep";

export interface WeekPlan {
  id: number;
  version: number;
  plannedDate: Date;
  servings: number;
  type: WeekPlanType;
  cooked: boolean;
  consumed: boolean;
  userId: number;
  recipeId: number | null;
  ingredientId: number | null;
  ingredientQty: number | null;
  ingredientUnit: string | null;
  manualTitle: string | null;
  manualCalories: number | null;
  manualProtein: number | null;
  manualCarbs: number | null;
  manualFat: number | null;
  manualFiber: number | null;
  manualNotes: string | null;
  mealTime: string | null;
  createdAt: Date;
}

export interface WeekPlanWithDetails extends WeekPlan {
  recipe: RecipeWithComponents | null;
  ingredient: {
    id: number;
    name: string;
    unit: string;
    imageUrl?: string | null;
  } | null;
  selections: WeekPlanSelection[];
}

export interface CreateWeekPlanDto {
  recipeId?: number;
  ingredientId?: number;
  ingredientQty?: number;
  ingredientUnit?: string;
  manualTitle?: string;
  manualCalories?: number;
  manualProtein?: number;
  manualCarbs?: number;
  manualFat?: number;
  manualFiber?: number;
  manualNotes?: string;
  mealTime?: string | null;
  consumed?: boolean;
  plannedDate: string;
  servings?: number;
  type?: WeekPlanType;
  selections?: number[];
}

export type ManualWeekPlanPatch = Partial<Pick<WeekPlan,
  "plannedDate" | "mealTime" | "manualTitle" | "manualCalories" |
  "manualProtein" | "manualCarbs" | "manualFat" | "manualFiber" |
  "manualNotes" | "consumed"
>>;

export interface ShoppingItem {
  ingredientId: number;
  name: string;
  unit: string;
  totalQuantity: number;
  quantityAtHome: number;
  quantityToBuy: number;
  manualQuantity?: number;
  isDisliked?: boolean;
  // Unidad preferida (ej: "3 dientes" en lugar de "12 g")
  preferredUnit?: string | null;
  preferredQuantity?: number | null;
  // Conversiones disponibles para cambiar de unidad en la lista
  conversions?: { unitName: string; gramsPerUnit: number }[];
}
