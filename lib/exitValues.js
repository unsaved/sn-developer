"use strict";

// Exit values that have a meaning for callers of our scripts.  Other nonzero values are failures.
module.exports = {
    REJECTED_STATUS: 2,      // snUpload:  Lint rejected the source
    FILES_FAILED_STATUS: 1,  // snMultiUpload:  At least one file was rejected or failed
};
