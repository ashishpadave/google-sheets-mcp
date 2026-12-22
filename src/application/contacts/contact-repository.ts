/**
 * The contact repository port (architecture, section 3).
 *
 * Application code reads and writes contacts through this interface only.
 * It knows nothing about Google Sheets: no spreadsheet IDs, worksheet names,
 * A1 ranges, row numbers or Google response objects cross it. Which
 * spreadsheet and worksheet are used is fixed by server configuration when
 * an implementation is constructed, never by a method argument.
 *
 * The repository provides primitives only. It does not coordinate writes,
 * detect duplicate emails or apply idempotency rules: under ADR-004 every
 * application write goes through the single write coordinator, which uses
 * these primitives.
 */
import type { Contact } from "../../domain/contacts";

export interface ContactRepository {
  /** Every contact, in worksheet order. */
  findAll(): Promise<Contact[]>;
  /** The contact with exactly this `contact_id`, or `null` if there is none. */
  findById(contactId: string): Promise<Contact | null>;
  /** Appends one contact. Never retried: see `ContactRepositoryError`. */
  append(contact: Contact): Promise<void>;
  /**
   * Replaces the stored contact whose ID is `contactId`. `contact.contact_id`
   * must equal `contactId`. Never retried: see `ContactRepositoryError`.
   */
  update(contactId: string, contact: Contact): Promise<void>;
}

/** The architecture's safe error categories (architecture, section 10). */
export type ContactRepositoryErrorCode =
  | "VALIDATION_ERROR"
  | "CONFIGURATION_ERROR"
  | "SHEET_NOT_FOUND"
  | "SHEET_SCHEMA_MISMATCH"
  | "CONTACT_NOT_FOUND"
  | "UPSTREAM_RATE_LIMITED"
  | "UPSTREAM_TIMEOUT"
  | "UPSTREAM_UNAVAILABLE"
  | "INTERNAL_ERROR";

export type ContactRepositoryErrorReason =
  // Arguments, rejected before any request is sent.
  /** `contactId` is not a canonical contact ID. */
  | "INVALID_CONTACT_ID"
  /** The contact does not satisfy the domain's stored-contact schema. */
  | "INVALID_CONTACT"
  /** `update` was given a contact whose ID differs from `contactId`. */
  | "CONTACT_ID_MISMATCH"
  /** `update` found no contact with that ID. */
  | "CONTACT_NOT_FOUND"
  // Worksheet contract.
  /** The configured spreadsheet does not exist or is not visible. */
  | "SPREADSHEET_NOT_FOUND"
  /** The configured worksheet does not exist in the spreadsheet. */
  | "WORKSHEET_NOT_FOUND"
  /** Row 1 is not exactly the eight contract headers, in order. */
  | "HEADER_MISMATCH"
  // Data integrity.
  /** A non-blank data row is not a canonical contact. */
  | "INVALID_CONTACT_ROW"
  /** Two data rows hold the same `contact_id`. */
  | "DUPLICATE_CONTACT_ID"
  /** The worksheet holds more contacts than the supported maximum. */
  | "CAPACITY_EXCEEDED"
  // Upstream.
  /** No access token could be obtained. */
  | "AUTHENTICATION_FAILED"
  /** Google refused the credentials or the spreadsheet is not shared (401, 403). */
  | "ACCESS_DENIED"
  /** Google rejected the request (4xx other than 401, 403, 404, 429). */
  | "REQUEST_REJECTED"
  /** Google answered HTTP 429. */
  | "RATE_LIMITED"
  /** No answer within the time limit. */
  | "REQUEST_TIMEOUT"
  /** The request could not be sent or the connection failed. */
  | "NETWORK_ERROR"
  /** HTTP 5xx, a redirect or another unexpected status. */
  | "SERVER_ERROR"
  /** A success status, but the body is not the expected response. */
  | "INVALID_RESPONSE";

const CODES: Record<
  Exclude<ContactRepositoryErrorReason, "AUTHENTICATION_FAILED">,
  ContactRepositoryErrorCode
> = {
  INVALID_CONTACT_ID: "VALIDATION_ERROR",
  INVALID_CONTACT: "VALIDATION_ERROR",
  CONTACT_ID_MISMATCH: "VALIDATION_ERROR",
  CONTACT_NOT_FOUND: "CONTACT_NOT_FOUND",
  SPREADSHEET_NOT_FOUND: "SHEET_NOT_FOUND",
  WORKSHEET_NOT_FOUND: "SHEET_NOT_FOUND",
  HEADER_MISMATCH: "SHEET_SCHEMA_MISMATCH",
  INVALID_CONTACT_ROW: "SHEET_SCHEMA_MISMATCH",
  DUPLICATE_CONTACT_ID: "SHEET_SCHEMA_MISMATCH",
  CAPACITY_EXCEEDED: "SHEET_SCHEMA_MISMATCH",
  ACCESS_DENIED: "CONFIGURATION_ERROR",
  REQUEST_REJECTED: "INTERNAL_ERROR",
  RATE_LIMITED: "UPSTREAM_RATE_LIMITED",
  REQUEST_TIMEOUT: "UPSTREAM_TIMEOUT",
  NETWORK_ERROR: "UPSTREAM_UNAVAILABLE",
  SERVER_ERROR: "UPSTREAM_UNAVAILABLE",
  INVALID_RESPONSE: "UPSTREAM_UNAVAILABLE",
};

const MESSAGES: Record<ContactRepositoryErrorReason, string> = {
  INVALID_CONTACT_ID: "The contact ID is not a valid contact ID.",
  INVALID_CONTACT: "The contact is not a valid stored contact.",
  CONTACT_ID_MISMATCH: "The contact's ID does not match the ID to update.",
  CONTACT_NOT_FOUND: "No contact has that ID.",
  SPREADSHEET_NOT_FOUND: "The configured spreadsheet was not found.",
  WORKSHEET_NOT_FOUND: "The configured worksheet was not found.",
  HEADER_MISMATCH:
    "The worksheet's header row must be exactly: contact_id, name, email, phone, company, notes, created_at, updated_at.",
  INVALID_CONTACT_ROW: "A worksheet row is not a valid contact.",
  DUPLICATE_CONTACT_ID: "The worksheet holds a contact ID more than once.",
  CAPACITY_EXCEEDED:
    "The worksheet holds more contacts than the supported maximum.",
  AUTHENTICATION_FAILED: "A Google access token could not be obtained.",
  ACCESS_DENIED: "Google denied access to the configured spreadsheet.",
  REQUEST_REJECTED: "Google rejected the Sheets API request.",
  RATE_LIMITED: "Google rate-limited the Sheets API request.",
  REQUEST_TIMEOUT: "The Sheets API did not answer in time.",
  NETWORK_ERROR: "The Sheets API could not be reached.",
  SERVER_ERROR: "The Sheets API returned an error.",
  INVALID_RESPONSE: "The Sheets API returned an invalid response.",
};

export interface ContactRepositoryErrorDetails {
  /** Required for `AUTHENTICATION_FAILED`: the token provider's category. */
  readonly code?: ContactRepositoryErrorCode;
  /** HTTP status of Google's answer, when there was one. */
  readonly status?: number;
  /**
   * Worksheet row of a data-integrity problem, for an operator to inspect.
   * Diagnostic only: repository methods never return row numbers.
   */
  readonly row?: number;
  /** Names of the contact fields that failed validation. Never values. */
  readonly fields?: readonly string[];
  /** See `ContactRepositoryError.outcomeUnknown`. */
  readonly outcomeUnknown?: boolean;
  readonly cause?: unknown;
}

/**
 * A repository operation failed.
 *
 * `code` is a safe architecture category; `reason` says what failed.
 * Messages are fixed strings. Errors never contain credentials, access
 * tokens, authorization headers, contact field values or Google's response
 * text.
 */
export class ContactRepositoryError extends Error {
  readonly code: ContactRepositoryErrorCode;
  readonly reason: ContactRepositoryErrorReason;
  readonly status: number | undefined;
  readonly row: number | undefined;
  readonly fields: readonly string[] | undefined;
  /**
   * True only for an `append` or `update` whose request may have reached
   * Google, so the write may or may not have been applied (a timeout, a lost
   * connection or a 5xx answer). The caller must reconcile by re-reading
   * rather than retry. False means the write was definitely not applied.
   */
  readonly outcomeUnknown: boolean;

  constructor(
    reason: ContactRepositoryErrorReason,
    details: ContactRepositoryErrorDetails = {},
  ) {
    super(
      MESSAGES[reason],
      details.cause === undefined ? undefined : { cause: details.cause },
    );
    this.name = "ContactRepositoryError";
    this.code =
      reason === "AUTHENTICATION_FAILED"
        ? (details.code ?? "INTERNAL_ERROR")
        : CODES[reason];
    this.reason = reason;
    this.status = details.status;
    this.row = details.row;
    this.fields = details.fields;
    this.outcomeUnknown = details.outcomeUnknown ?? false;
  }
}
