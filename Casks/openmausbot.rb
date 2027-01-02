cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.228"
  sha256 arm:   "d068a24a3a58e0cf26ae17b7c4a67ead8c63342df6dba5fc73fc630d3a90e3c9",
         intel: "f9ad36b7578eddee82a5d89a67e943df54d5943b16477130b5b3600e96b77d24"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
