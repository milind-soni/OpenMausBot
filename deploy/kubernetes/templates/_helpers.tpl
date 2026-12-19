{{- define "openmausbot.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "openmausbot.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name (include "openmausbot.name" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "openmausbot.labels" -}}
app.kubernetes.io/name: {{ include "openmausbot.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "openmausbot.selectorLabels" -}}
app.kubernetes.io/name: {{ include "openmausbot.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "openmausbot.harnessContainerName" -}}harness{{- end }}
{{- define "openmausbot.caddyContainerName" -}}caddy{{- end }}

{{- define "openmausbot.validateValues" -}}
{{- if not .Values.publicURL -}}
{{- fail "publicURL is required. Set it to the HTTPS origin where this server is reachable (e.g. https://maus.example.com)." -}}
{{- end -}}
{{- if not (hasPrefix "https://" .Values.publicURL) -}}
{{- fail (printf "publicURL must start with https://, got %q" .Values.publicURL) -}}
{{- end -}}
{{- $stripped := .Values.publicURL | trimPrefix "https://" -}}
{{- if not $stripped -}}
{{- fail "publicURL must have a non-empty host after https://" -}}
{{- end -}}
{{- if or (contains "/" $stripped) (contains "?" $stripped) (contains "#" $stripped) -}}
{{- fail (printf "publicURL must not contain a path, query string or fragment, got %q" .Values.publicURL) -}}
{{- end -}}
{{- if contains ":" $stripped -}}
{{- fail (printf "publicURL must not contain a port number, got %q" .Values.publicURL) -}}
{{- end -}}
{{- $turns := .Values.turnsMaxRunning -}}
{{- if not (or (kindIs "float64" $turns) (kindIs "int64" $turns)) -}}
{{- fail (printf "turnsMaxRunning must be a number, got %T" $turns) -}}
{{- end -}}
{{- $turnsInt := int $turns -}}
{{- if lt $turnsInt 1 -}}
{{- fail (printf "turnsMaxRunning must be a positive integer, got %v" $turns) -}}
{{- end -}}
{{- if and (kindIs "float64" $turns) (ne $turns (float64 $turnsInt)) -}}
{{- fail (printf "turnsMaxRunning must be a positive integer, got %v" $turns) -}}
{{- end -}}
{{- end -}}

{{- define "openmausbot.validateEntraOidc" -}}
{{- if .Values.entraOidc.enabled -}}
{{- range $field := list "issuer" "tenantId" "clientId" "clientSecretName" -}}
{{- if not (index $.Values.entraOidc $field) -}}
{{- fail (printf "entraOidc.%s is required when entraOidc.enabled is true" $field) -}}
{{- end -}}
{{- end -}}
{{- $expectedIssuer := printf "https://login.microsoftonline.com/%s/v2.0" .Values.entraOidc.tenantId -}}
{{- if ne .Values.entraOidc.issuer $expectedIssuer -}}
{{- fail (printf "entraOidc.issuer must be exactly %q and its tenant must match entraOidc.tenantId" $expectedIssuer) -}}
{{- end -}}
{{- if .Values.emailOtp.enabled -}}
{{- fail "emailOtp.enabled must be false when entraOidc.enabled is true" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "openmausbot.validateWonderworkBroker" -}}
{{- if .Values.wonderworkBroker.enabled -}}
{{- range $field := list "url" "serviceSecretName" "serviceSecretKey" -}}
{{- if not (index $.Values.wonderworkBroker $field) -}}
{{- fail (printf "wonderworkBroker.%s is required when wonderworkBroker.enabled is true" $field) -}}
{{- end -}}
{{- end -}}
{{- if ne .Values.wonderworkBroker.url "http://wonderwork:8000" -}}
{{- fail "wonderworkBroker.url must be exactly http://wonderwork:8000" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "openmausbot.hostFromPublicURL" -}}
{{- .Values.publicURL | trimPrefix "https://" | trimSuffix "/" -}}
{{- end -}}

{{- define "openmausbot.commonLabels" -}}
{{- merge (include "openmausbot.labels" . | fromYaml) .Values.commonLabels | toYaml }}
{{- end }}

{{- define "openmausbot.commonAnnotations" -}}
{{- .Values.commonAnnotations | toYaml }}
{{- end }}

{{- define "openmausbot.imageRef" -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository .Values.image.tag -}}
{{- end -}}
{{- end -}}

{{- define "openmausbot.validateProjectWorkspaces" -}}
{{- if .Values.projectWorkspaces.enabled -}}
{{- if not .Values.computerProvider.enabled -}}
{{- fail "computerProvider.enabled=true is required when projectWorkspaces.enabled is true" -}}
{{- end -}}
{{- if not .Values.entraOidc.enabled -}}
{{- fail "entraOidc.enabled=true is required when projectWorkspaces.enabled is true" -}}
{{- end -}}
{{- if not .Values.projectWorkspaces.forgejo.origin -}}
{{- fail "projectWorkspaces.forgejo.origin is required when projectWorkspaces.enabled is true" -}}
{{- end -}}
{{- if not .Values.projectWorkspaces.forgejo.serviceSecretName -}}
{{- fail "projectWorkspaces.forgejo.serviceSecretName is required when projectWorkspaces.enabled is true" -}}
{{- end -}}
{{- if not .Values.projectWorkspaces.forgejo.serviceSecretKey -}}
{{- fail "projectWorkspaces.forgejo.serviceSecretKey is required when projectWorkspaces.enabled is true" -}}
{{- end -}}
{{- if not .Values.projectWorkspaces.forgejo.workspaceClaimName -}}
{{- fail "projectWorkspaces.forgejo.workspaceClaimName is required when projectWorkspaces.enabled is true" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "openmausbot.validateComputerProvider" -}}
{{- if .Values.computerProvider.enabled -}}
{{- if not .Values.computerProvider.className -}}
{{- fail "computerProvider.className is required when computerProvider.enabled is true" -}}
{{- end -}}
{{- end -}}
{{- end -}}