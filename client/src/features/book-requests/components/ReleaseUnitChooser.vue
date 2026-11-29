<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { AudioLines, BookOpen, Images, Loader2 } from '@lucide/vue'
import type { ReleaseUnitChoice, SelectReleaseUnitPayload, StoredBookRequestMediaKind } from '@bookorbit/types'
import { Button } from '@/components/ui/button'
import { formatBytes } from '@/lib/formatting'
import RequestDrawerSection from './RequestDrawerSection.vue'

const props = defineProps<{
  units: ReleaseUnitChoice[]
  busy: boolean
  mediaKind: StoredBookRequestMediaKind
}>()

const emit = defineEmits<{ choose: [SelectReleaseUnitPayload] }>()

const { t } = useI18n()

/** Nothing is preselected: the whole point is that BookOrbit could not tell which one was wanted. */
const selected = ref<number | null>(null)
const selectedParts = ref<number[]>([])
const showParts = ref(false)
const audioUnits = computed(() => props.units.filter((unit) => unit.mediaKind === 'audiobook'))
const canCombine = computed(() => props.mediaKind === 'audiobook' && audioUnits.value.length > 1)
const allAudio = computed(() => audioUnits.value.length === props.units.length)
const choosingParts = computed(() => canCombine.value && (allAudio.value || showParts.value))
const visibleUnits = computed(() => (choosingParts.value ? audioUnits.value : props.units))
const title = computed(() => t(choosingParts.value ? 'bookRequests.chooser.partsTitle' : 'bookRequests.chooser.title'))
const canImport = computed(() => (choosingParts.value ? selectedParts.value.length > 0 : selected.value !== null))
const allSelected = computed(() => selectedParts.value.length === audioUnits.value.length)

const UNIT_ICONS = { ebook: BookOpen, audiobook: AudioLines, comic: Images } as const

function unitLabel(unit: ReleaseUnitChoice): string {
  return unit.title ?? t('bookRequests.chooser.untitled')
}

function unitDetail(unit: ReleaseUnitChoice): string {
  const parts = [t(`bookRequests.chooser.mediaKind.${unit.mediaKind}`), t('bookRequests.chooser.files', { count: unit.contentFileCount })]
  if (unit.sizeBytes !== null) parts.push(formatBytes(unit.sizeBytes))
  return parts.join(' · ')
}

function handleImport() {
  if (choosingParts.value) {
    const [first, ...rest] = selectedParts.value
    if (first !== undefined) emit('choose', rest.length ? { unitIndexes: [first, ...rest] } : { unitIndex: first })
  } else if (selected.value !== null) {
    emit('choose', { unitIndex: selected.value })
  }
}

function handleToggleParts() {
  showParts.value = !showParts.value
}

function handleToggleAll() {
  selectedParts.value = allSelected.value ? [] : audioUnits.value.map((unit) => unit.index)
}
</script>

<template>
  <RequestDrawerSection :title="title">
    <p class="text-[13px] text-muted-foreground">
      {{ choosingParts ? t('bookRequests.chooser.partsHint') : t('bookRequests.chooser.hint', { count: props.units.length }) }}
    </p>

    <fieldset class="mt-3" :disabled="props.busy">
      <legend class="sr-only">{{ title }}</legend>

      <div v-if="canCombine" class="mb-2 flex flex-wrap gap-2">
        <Button v-if="!allAudio" variant="outline" size="sm" @click="handleToggleParts">
          {{ t(choosingParts ? 'bookRequests.chooser.chooseBook' : 'bookRequests.chooser.combineParts') }}
        </Button>
        <Button v-if="choosingParts" variant="outline" size="sm" @click="handleToggleAll">
          {{ t(allSelected ? 'bookRequests.chooser.clearParts' : 'bookRequests.chooser.selectAllParts') }}
        </Button>
      </div>

      <div class="grid gap-1.5">
        <label
          v-for="unit in visibleUnits"
          :key="unit.index"
          class="flex cursor-pointer items-start gap-2.5 rounded-sm border p-2.5 transition-colors motion-reduce:transition-none"
          :class="
            (choosingParts ? selectedParts.includes(unit.index) : selected === unit.index)
              ? 'border-primary bg-primary/5'
              : 'border-border hover:border-ring/50'
          "
        >
          <input v-if="choosingParts" v-model="selectedParts" type="checkbox" name="release-part" class="mt-1 accent-primary" :value="unit.index" />
          <input v-else v-model="selected" type="radio" name="release-unit" class="mt-1 accent-primary" :value="unit.index" />
          <component :is="UNIT_ICONS[unit.mediaKind]" class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span class="min-w-0 flex-1">
            <span class="block text-sm [overflow-wrap:anywhere] text-foreground">{{ unitLabel(unit) }}</span>
            <span class="block text-xs text-muted-foreground">{{ unitDetail(unit) }}</span>
          </span>
        </label>
      </div>
    </fieldset>

    <Button class="mt-3" :disabled="!canImport || props.busy" @click="handleImport">
      <Loader2 v-if="props.busy" class="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      {{ t(choosingParts && selectedParts.length > 1 ? 'bookRequests.chooser.importParts' : 'bookRequests.chooser.import') }}
    </Button>
  </RequestDrawerSection>
</template>
