# Contributing

This project welcomes contributions and suggestions. Most contributions require you to agree to a
Contributor License Agreement (CLA) declaring that you have the right to, and actually do, grant us
the rights to use your contribution. For details, visit <https://cla.opensource.microsoft.com>.

When you submit a pull request, a CLA bot will automatically determine whether you need to provide
a CLA and decorate the PR appropriately (for example, status check or comment). Follow the
instructions provided by the bot. You will only need to do this once across all repositories using
our CLA.

This project has adopted the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/).
For more information, see the [Code of Conduct FAQ](https://opensource.microsoft.com/codeofconduct/faq/)
or contact [opencode@microsoft.com](mailto:opencode@microsoft.com) with any additional questions or comments.

## Reporting issues

Search existing issues before opening a new one. Include steps to reproduce, expected and actual
behavior, and your environment. Do not report security vulnerabilities through public issues; see
[SECURITY.md](SECURITY.md).

## Submitting changes

1. Fork the repository and create a branch for your change.
2. Make your change, keeping it focused. Include this header in every new source file:

   ```
   // Copyright (c) Microsoft Corporation.
   // Licensed under the MIT license.
   ```

   Use `#` instead of `//` in Terraform files.
3. Make sure `npm run check` and `npm test` pass.
4. Open a pull request that describes the change and why it is needed.
