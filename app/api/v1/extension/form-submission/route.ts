import { handleFormSubmission, handleFormSubmissionOptions } from "@/lib/api/form-submission";

/** @public-internal — browser-extension preference observation. */
export const POST = handleFormSubmission;
export const OPTIONS = handleFormSubmissionOptions;
