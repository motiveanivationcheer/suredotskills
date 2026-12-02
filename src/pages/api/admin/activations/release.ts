import type { APIRoute } from 'astro';
import { POST as approvePost, OPTIONS as approveOptions } from '../approve-payment';

export const prerender = false;
export const OPTIONS = approveOptions;
export const POST: APIRoute = approvePost;
