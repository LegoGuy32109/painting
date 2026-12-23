// The few assertions these tests use, on top of Bun's own `expect`.
import { expect } from "bun:test";

type ErrorClass<E extends Error> = abstract new (...args: any[]) => E;

export function assert(value: unknown, message?: string): asserts value {
  expect(value, message).toBeTruthy();
}

export function assertExists<T>(
  value: T,
  message?: string,
): asserts value is NonNullable<T> {
  expect(value ?? null, message).not.toBeNull();
}

export function assertEquals<T>(actual: T, expected: T, message?: string): void {
  expect(actual, message).toStrictEqual(expected);
}

export function assertNotEquals<T>(actual: T, expected: T, message?: string): void {
  expect(actual, message).not.toStrictEqual(expected);
}

export function assertMatch(actual: string, expected: RegExp, message?: string): void {
  expect(actual, message).toMatch(expected);
}

export function assertStringIncludes(actual: string, expected: string, message?: string): void {
  expect(actual, message).toContain(expected);
}

function checkError<E extends Error>(
  error: unknown,
  errorClass?: ErrorClass<E>,
  messageIncludes?: string,
): E {
  if (errorClass) expect(error).toBeInstanceOf(errorClass);
  if (messageIncludes) expect((error as Error).message).toContain(messageIncludes);
  return error as E;
}

export function assertThrows<E extends Error = Error>(
  run: () => unknown,
  errorClass?: ErrorClass<E>,
  messageIncludes?: string,
): E {
  try {
    run();
  } catch (error) {
    return checkError(error, errorClass, messageIncludes);
  }
  throw new Error("expected the function to throw");
}

export async function assertRejects<E extends Error = Error>(
  run: () => PromiseLike<unknown>,
  errorClass?: ErrorClass<E>,
  messageIncludes?: string,
): Promise<E> {
  try {
    await run();
  } catch (error) {
    return checkError(error, errorClass, messageIncludes);
  }
  throw new Error("expected the promise to reject");
}

export function assertStrictEquals<T>(actual: T, expected: T, message?: string): void {
  expect(actual, message).toBe(expected);
}
