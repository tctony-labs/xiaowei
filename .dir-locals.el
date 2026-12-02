;; Extend the user's LSP watch exclusions with this project's generated output.
((nil
  . ((eval
      . (when (boundp 'lsp-file-watch-ignored-directories)
          (setq-local lsp-file-watch-ignored-directories
                      (append '("[/\\\\]mobile[/\\\\]build\\'"
                                "[/\\\\]desktop[/\\\\]out-test\\'"
                                "[/\\\\]coverage\\'")
                              (default-value 'lsp-file-watch-ignored-directories))))))))
