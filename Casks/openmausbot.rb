cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.226"
  sha256 arm:   "a49cdfcb16a647f2c781680af2d78434e9f4408331dab055e18efaaea24557fc",
         intel: "598265d1b88ca6f138fec5866f55356ad693df4848b9d5337eda262e1f52fcda"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
