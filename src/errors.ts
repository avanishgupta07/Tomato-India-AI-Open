export class ApiError extends Error {
 statusCode: number; code: string;
 constructor(statusCode: number, code: string, message: string) { super(message); this.statusCode=statusCode; this.code=code; }
}
export function fail(status: number, code: string, message: string): never { throw new ApiError(status,code,message); }
export function requireId(value: unknown): string {
 if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) fail(400,'INVALID_ID','Expected a UUID');
 return value;
}
